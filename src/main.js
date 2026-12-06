const fs = require('fs');
const https = require('https');
const ftp = require('basic-ftp');

async function sendTelegram(text) {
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
    
    console.log('Успешное подключение. Текущая директория:');
    const currentDir = await client.pwd();
    console.log(currentDir);
    
    console.log('Список файлов в текущей директории:');
    const files = await client.list();
    files.forEach(f => console.log(f.name + (f.isDirectory ? '/' : '')));
    
    const ftpDir = process.env.FTP_DIR;
    console.log('Переход в директорию:', ftpDir);
    await client.ensureDir(ftpDir);
    
    console.log('Список файлов в ' + ftpDir + ':');
    const filesInDir = await client.list();
    filesInDir.forEach(f => console.log(f.name + (f.isDirectory ? '/' : '')));

    console.log('Скачивание исходных файлов...');
    await client.downloadTo('quotes.json', ftpDir + '/quotes.json');
    await client.downloadTo('announcements.json', ftpDir + '/announcements.json');
    await client.downloadTo('weekly.json', ftpDir + '/weekly.json');
    
    let state = { 
      lastQuoteDate: '', 
      announcements: {}, 
      weeklySlots: {}, 
      currentQuote: '', 
      currentWeeklyText: '', 
      lastWeeklyDate: '' 
    };
    
    try {
      await client.downloadTo('state.json', ftpDir + '/state.json');
      state = JSON.parse(fs.readFileSync('state.json', 'utf8'));
    } catch (e) {
      console.log('Файл state.json не найден, начинаем с чистого листа.');
    }

    console.log('Обработка данных...');
    const quotes = JSON.parse(fs.readFileSync('quotes.json', 'utf8'));
    const announcements = JSON.parse(fs.readFileSync('announcements.json', 'utf8'));
    const weekly = JSON.parse(fs.readFileSync('weekly.json', 'utf8'));

    const now = new Date();
    const today = now.toISOString().split('T')[0];
    const currentDay = now.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
    const currentHour = now.getHours();
    const currentTimestamp = Math.floor(now.getTime() / 1000);

    let siteData = { quote: '', announcements: [], weekly: '' };

    if (state.lastQuoteDate !== today) {
      const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
      siteData.quote = randomQuote;
      await sendTelegram('<b>Цитата дня:</b>\n\n' + randomQuote);
      state.lastQuoteDate = today;
      state.currentQuote = randomQuote;
    } else {
      siteData.quote = state.currentQuote || '';
    }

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
    if (weekly[currentDay] && weekly[currentDay][currentHour] && !state.weeklySlots[slotId]) {
      let text = weekly[currentDay][currentHour];
      text = text.replace(/\[.*?\]/g, '').trim();
      siteData.weekly = text;
      await sendTelegram('<b>Расписание:</b>\n\n' + text);
      state.weeklySlots[slotId] = true;
      state.currentWeeklyText = text;
    } else if (state.currentWeeklyText && state.lastWeeklyDate === today) {
      siteData.weekly = state.currentWeeklyText;
    }
    state.lastWeeklyDate = today;

    fs.writeFileSync('site-data.json', JSON.stringify(siteData, null, 2));
    fs.writeFileSync('state.json', JSON.stringify(state, null, 2));

    console.log('Загрузка результатов обратно на хостинг...');
    await client.uploadFrom('site-data.json', ftpDir + '/site-data.json');
    await client.uploadFrom('state.json', ftpDir + '/state.json');
    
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