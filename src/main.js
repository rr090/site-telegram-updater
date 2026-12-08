const fs = require('fs');
const https = require('https');
const ftp = require('basic-ftp');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function sendTelegram(text, retries = 3) {
  console.log('Отправка в Telegram:', text.substring(0, 50) + '...');
  const url = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage';
  const postData = JSON.stringify({ 
    chat_id: process.env.TELEGRAM_CHAT_ID, 
    text: text, 
    parse_mode: 'HTML' 
  });
  
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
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
      return result;
    } catch (err) {
      console.log(`Попытка ${attempt}/${retries} не удалась: ${err.message}`);
      if (attempt < retries) {
        console.log('Ждем 5 секунд перед повторной попыткой...');
        await sleep(5000);
      } else {
        throw err;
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
    console.log('=========================================');

    let siteData = { quote: '', announcements: [], weekly: '' };

    if (state.lastQuoteDate !== today) {
      const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
      siteData.quote = randomQuote;
      await sendTelegram('<b>Цитата дня:</b>\n\n' + randomQuote);
      state.lastQuoteDate = today;
      state.currentQuote = randomQuote;
      console.log('Цитата опубликована.');
    } else {
      siteData.quote = state.currentQuote || '';
    }

    const currentTimestamp = Math.floor(now.getTime() / 1000);
    for (const ann of announcements) {
      const annId = ann.id || ann.text.substring(0, 30);
      if (!state.announcements[annId]) {
        state.announcements[annId] = { startTime: currentTimestamp, expired: false };
        await sendTelegram('<b>Объявление:</b>\n\n' + ann.text);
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

    const slotId = today + '_' + currentDay + '_' + currentHour;
    console.log(`[ПРОВЕРКА РАСПИСАНИЯ] Ищем слот: день="${currentDay}", час="${currentHour}"`);
    
    if (weekly[currentDay]) {
        console.log(`[ПРОВЕРКА] В файле есть записи для дня "${currentDay}". Доступные часы:`, Object.keys(weekly[currentDay]));
        console.log(`[ПРОВЕРКА] Есть ли запись именно на час "${currentHour}"?`, weekly[currentDay][currentHour] ? 'ДА' : 'НЕТ');
    } else {
        console.log(`[ПРОВЕРКА] В файле НЕТ записей для дня "${currentDay}"`);
    }

    if (weekly[currentDay] && weekly[currentDay][currentHour] && !state.weeklySlots[slotId]) {
      console.log('Совпадение найдено! Публикуем расписание...');
      let text = weekly[currentDay][currentHour];
      text = text.replace(/\[.*?\]/g, '').trim();
      siteData.weekly = text;
      await sendTelegram('<b>Расписание:</b>\n\n' + text);
      state.weeklySlots[slotId] = true;
      state.currentWeeklyText = text;
      console.log('Расписание успешно опубликовано.');
    } else if (state.currentWeeklyText && state.lastWeeklyDate === today) {
      siteData.weekly = state.currentWeeklyText;
      console.log('Расписание на сегодня уже было опубликовано, используем текущее.');
    } else {
      console.log('Пропуск: либо нет записи на этот час, либо она уже опубликована.');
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