const fs = require('fs');
const https = require('https');
const ftp = require('basic-ftp');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendTelegram(text, retries = 3) {
  console.log('Отправка в Telegram:', text.substring(0, 50) + '...');
  
  const chatIds = [process.env.TELEGRAM_CHAT_ID];
  if (process.env.TELEGRAM_CHAT_ID_2) {
    chatIds.push(process.env.TELEGRAM_CHAT_ID_2);
  }
  
  for (const chatId of chatIds) {
    console.log(`Отправка в канал: ${chatId}`);
    
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const url = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage';
        const postData = JSON.stringify({ 
          chat_id: chatId, 
          text: text, 
          parse_mode: 'HTML' 
        });
        
        const result = await new Promise((resolve, reject) => {
          const req = https.request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) },
            timeout: 30000
          }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
              console.log('Telegram ответ:', res.statusCode, data.substring(0, 100));
              if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
              else reject(new Error('Telegram error: ' + data));
            });
          });
          req.on('error', reject);
          req.on('timeout', () => {
            req.destroy();
            reject(new Error('Request timeout'));
          });
          req.write(postData);
          req.end();
        });
        console.log(`Успешно отправлено в канал ${chatId}`);
        await sleep(2000);
      } catch (err) {
        console.log(`Попытка ${attempt}/${retries} для канала ${chatId} не удалась: ${err.message}`);
        if (attempt < retries) {
          console.log('Ждем 5 секунд перед повторной попыткой...');
          await sleep(5000);
        } else {
          console.error(`Не удалось отправить в канал ${chatId} после ${retries} попыток`);
        }
      }
    }
  }
}

async function main() {
  console.log('Подключение к FTP...');
  const client = new ftp.Client();
  client.ftp.verbose = false;
  
  try {
    await client.access({
      host: process.env.FTP_HOST,
      user: process.env.FTP_USER,
      password: process.env.FTP_PASSWORD,
      secure: false
    });
    
    const ftpDir = process.env.FTP_DIR;
    await client.ensureDir(ftpDir);
    
    console.log('Скачивание исходных файлов...');
    await client.downloadTo('quotes.json', 'quotes.json');
    await client.downloadTo('announcements.json', 'announcements.json');
    await client.downloadTo('weekly.json', 'weekly.json');
    
    let settings = { quoteHour: 7 };
    try {
      await client.downloadTo('settings.json', 'settings.json');
      settings = JSON.parse(fs.readFileSync('settings.json', 'utf8'));
      console.log('Настройки загружены:', settings);
    } catch (e) {
      console.log('Файл settings.json не найден, используем значение по умолчанию (7:00).');
    }
    
    let quoteHour = parseInt(settings.quoteHour, 10);
    if (isNaN(quoteHour) || quoteHour < 0 || quoteHour > 23) {
      console.log('Неверное значение quoteHour, используем 7:00');
      quoteHour = 7;
    }
    
    let state = { 
      lastQuoteDate: '', 
      announcements: {}, 
      weeklySlots: {}, 
      currentQuote: '', 
      currentWeeklyText: '', 
      lastWeeklyDate: '' 
    };
    
    try {
      await client.downloadTo('state.json', 'state.json');
      state = JSON.parse(fs.readFileSync('state.json', 'utf8'));
    } catch (e) {
      console.log('Файл state.json не найден, начинаем с чистого листа.');
    }

    const quotes = JSON.parse(fs.readFileSync('quotes.json', 'utf8'));
    const announcements = JSON.parse(fs.readFileSync('announcements.json', 'utf8'));
    const weekly = JSON.parse(fs.readFileSync('weekly.json', 'utf8'));

    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', { 
        timeZone: 'Europe/Moscow', 
        year: 'numeric', month: '2-digit', day: '2-digit', 
        weekday: 'long', hour: '2-digit', hour12: false 
    });
    const parts = formatter.formatToParts(now);
    const get = (type) => parts.find(p => p.type === type).value;

    const today = `${get('year')}-${get('month')}-${get('day')}`;
    const currentDay = get('weekday').toLowerCase();
    const currentHour = parseInt(get('hour'), 10);
    
    console.log('=========================================');
    console.log(`[ВРЕМЯ] Сейчас по Москве: ${today}, день: ${currentDay}, час: ${currentHour}`);
    console.log(`[ВРЕМЯ] Цитата должна публиковаться в ${quoteHour}:00`);
    console.log('=========================================');

    let siteData = { quote: '', announcements: [], weekly: '' };

    // ЦИТАТА ДНЯ - публикуется в указанный час (±1 час для надёжности)
    // НО только если сегодня еще не публиковали
    if (state.lastQuoteDate !== today) {
      // Проверяем, наступил ли нужный час (±1 час)
      const hourDiff = Math.abs(currentHour - quoteHour);
      if (hourDiff <= 1) {
        const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
        siteData.quote = randomQuote;
        await sendTelegram('<b>Цитата дня:</b>\n\n' + randomQuote);
        state.lastQuoteDate = today;
        state.currentQuote = randomQuote;
        console.log('Цитата опубликована.');
        await sleep(3000);
      } else {
        console.log(`Цитата публикуется в ${quoteHour}:00 МСК. Сейчас ${currentHour}:00. Ждем нужного времени.`);
      }
    } else {
      siteData.quote = state.currentQuote || '';
      console.log('Цитата сегодня уже публиковалась.');
    }

    // ОБЪЯВЛЕНИЯ - публикуем только новые
    const currentTimestamp = Math.floor(now.getTime() / 1000);
    for (const ann of announcements) {
      const annId = ann.id || ann.text.substring(0, 30);
      if (!state.announcements[annId]) {
        state.announcements[annId] = { startTime: currentTimestamp, expired: false };
        await sendTelegram(ann.text);
        await sleep(3000);
      }
      const annState = state.announcements[annId];
      const ttl = ann.ttlHours || 0;
      if (ttl > 0 && (currentTimestamp - annState.startTime) > (ttl * 3600)) {
        annState.expired = true;
      }
      if (!annState.expired) {
        siteData.announcements.push(ann.text);
      }
    }

    // ЕЖЕНЕДЕЛЬНОЕ РАСПИСАНИЕ - публикуем ТОЛЬКО если текущий час РАВЕН часу слота
    if (weekly[currentDay]) {
      console.log(`[ПРОВЕРКА РАСПИСАНИЯ] День: ${currentDay}, текущий час: ${currentHour}`);
      console.log(`[ПРОВЕРКА] Доступные часы в файле:`, Object.keys(weekly[currentDay]));
      
      let latestText = '';
      let publishedCount = 0;
      
      for (const hourStr in weekly[currentDay]) {
        const slotHour = parseInt(hourStr, 10);
        const slotId = today + '_' + currentDay + '_' + slotHour;
        
        console.log(`[ПРОВЕРКА] Слот ${slotHour}:00 - текущий час ${currentHour}, совпадает? ${currentHour === slotHour}, уже публиковался? ${state.weeklySlots[slotId] ? 'ДА' : 'НЕТ'}`);
        
        if (currentHour === slotHour && !state.weeklySlots[slotId]) {
          let text = weekly[currentDay][hourStr];
          text = text.replace(/\[.*?\]/g, '').trim();
          
          console.log(`Публикуем слот ${slotHour}:00...`);
          await sendTelegram(text);
          state.weeklySlots[slotId] = true;
          latestText = text;
          publishedCount++;
          await sleep(3000);
        }
      }
      
      if (publishedCount > 0) {
        siteData.weekly = latestText;
        state.currentWeeklyText = latestText;
        console.log(`Опубликовано слотов: ${publishedCount}`);
      } else if (state.currentWeeklyText && state.lastWeeklyDate === today) {
        siteData.weekly = state.currentWeeklyText;
        console.log('Используем текущее расписание.');
      } else {
        console.log('Нет слотов для публикации в текущий час.');
      }
    } else {
      console.log(`[ПРОВЕРКА] В файле НЕТ записей для дня "${currentDay}"`);
    }
    state.lastWeeklyDate = today;

    fs.writeFileSync('site-data.json', JSON.stringify(siteData, null, 2));
    fs.writeFileSync('state.json', JSON.stringify(state, null, 2));

    await client.uploadFrom('site-data.json', 'site-data.json');
    await client.uploadFrom('state.json', 'state.json');
    
    console.log('Успешно завершено.');
  } catch (err) {
    console.error('Ошибка:', err);
    process.exit(1);
  } finally {
    client.close();
  }
}

main().catch(err => {
  console.error('FATAL ERROR:', err);
  process.exit(1);
});