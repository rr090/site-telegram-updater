const fs = require('fs');
const https = require('https');
const ftp = require('basic-ftp');

async function sendTelegram(text) {
  console.log('Отправка в Telegram:', text.substring(0, 50) + '...');
  const url = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage';
  const postData = JSON.stringify({ 
    chat_id: process.env.TELEGRAM_CHAT_ID, 
    text: text, 
    parse_mode: 'HTML' 
  });
  
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) }
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        console.log('Telegram ответ:', res.statusCode, data.substring(0, 100));
        if (res.statusCode >= 200 && res.statusCode < 300) resolve();
        else reject(new Error('Telegram error: ' + data));
      });
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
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
    console.log('Переход в директорию:', ftpDir);
    await client.ensureDir(ftpDir);
    
    console.log('Скачивание исходных файлов...');
    await client.downloadTo('quotes.json', 'quotes.json');
    await client.downloadTo('announcements.json', 'announcements.json');
    await client.downloadTo('weekly.json', 'weekly.json');
    console.log('Исходные файлы скачаны.');
    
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
      console.log('Файл state.json загружен.');
    } catch (e) {
      console.log('Файл state.json не найден, начинаем с чистого листа.');
    }

    console.log('Обработка данных...');
    const quotes = JSON.parse(fs.readFileSync('quotes.json', 'utf8'));
    const announcements = JSON.parse(fs.readFileSync('announcements.json', 'utf8'));
    const weekly = JSON.parse(fs.readFileSync('weekly.json', 'utf8'));
    
    console.log('Цитат загружено:', quotes.length);
    console.log('Объявлений загружено:', announcements.length);

    const now = new Date();
    const moscowTime = new Date(now.toLocaleString("en-US", { timeZone: "Europe/Moscow" }));
    
    const year = moscowTime.getFullYear();
    const month = String(moscowTime.getMonth() + 1).padStart(2, '0');
    const day = String(moscowTime.getDate()).padStart(2, '0');
    const today = year + '-' + month + '-' + day;
    
    const currentDay = moscowTime.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
    const currentHour = moscowTime.getHours();
    const currentTimestamp = Math.floor(now.getTime() / 1000);
    
    console.log('Сегодня (МСК):', today);
    console.log('День недели (МСК):', currentDay);
    console.log('Час (МСК):', currentHour);
    console.log('Последняя публикация цитаты:', state.lastQuoteDate);

    let siteData = { quote: '', announcements: [], weekly: '' };

    if (state.lastQuoteDate !== today) {
      console.log('Публикуем новую цитату...');
      const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
      siteData.quote = randomQuote;
      await sendTelegram('<b>Цитата дня:</b>\n\n' + randomQuote);
      state.lastQuoteDate = today;
      state.currentQuote = randomQuote;
      console.log('Цитата опубликована.');
    } else {
      console.log('Цитата сегодня уже публиковалась.');
      siteData.quote = state.currentQuote || '';
    }

    console.log('Обработка объявлений...');
    for (const ann of announcements) {
      const annId = ann.id || ann.text.substring(0, 30);
      console.log('Объявление:', annId);
      
      if (!state.announcements[annId]) {
        console.log('Новое объявление, публикуем...');
        state.announcements[annId] = { startTime: currentTimestamp, expired: false };
        await sendTelegram('<b>Объявление:</b>\n\n' + ann.text);
      }
      
      const annState = state.announcements[annId];
      const ttl = ann.ttlHours || 0;
      if (ttl > 0 && (currentTimestamp - annState.startTime) > (ttl * 3600)) {
        annState.expired = true;
        console.log('Объявление истекло.');
      }
      
      if (!annState.expired) {
        siteData.announcements.push(ann.text);
      }
    }

    const slotId = today + '_' + currentDay + '_' + currentHour;
    console.log('Проверка недельного расписания, слот:', slotId);
    
    if (weekly[currentDay] && weekly[currentDay][currentHour] && !state.weeklySlots[slotId]) {
      console.log('Публикуем недельное расписание...');
      let text = weekly[currentDay][currentHour];
      text = text.replace(/\[.*?\]/g, '').trim();
      siteData.weekly = text;
      await sendTelegram('<b>Расписание:</b>\n\n' + text);
      state.weeklySlots[slotId] = true;
      state.currentWeeklyText = text;
      console.log('Расписание опубликовано.');
    } else if (state.currentWeeklyText && state.lastWeeklyDate === today) {
      siteData.weekly = state.currentWeeklyText;
      console.log('Используем текущее расписание.');
    } else {
      console.log('Нет расписания для текущего времени или оно уже опубликовано.');
    }
    state.lastWeeklyDate = today;

    console.log('Сохраняем локальные файлы...');
    fs.writeFileSync('site-data.json', JSON.stringify(siteData, null, 2));
    fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
    console.log('Локальные файлы сохранены.');

    console.log('Загрузка результатов обратно на хостинг...');
    await client.uploadFrom('site-data.json', 'site-data.json');
    console.log('site-data.json загружен.');
    await client.uploadFrom('state.json', 'state.json');
    console.log('state.json загружен.');
    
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