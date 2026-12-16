const fs = require('fs');
const https = require('https');
const ftp = require('basic-ftp');

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function getChatIds() {
  const ids = new Set();
  if (process.env.TELEGRAM_CHAT_ID && process.env.TELEGRAM_CHAT_ID.trim()) {
    ids.add(String(process.env.TELEGRAM_CHAT_ID).trim());
  }
  if (process.env.TELEGRAM_CHAT_ID_2 && process.env.TELEGRAM_CHAT_ID_2.trim()) {
    ids.add(String(process.env.TELEGRAM_CHAT_ID_2).trim());
  }
  return Array.from(ids);
}

async function sendTelegram(text, retries = 3) {
  console.log('Отправка в Telegram:', text.substring(0, 50) + '...');
  
  const chatIds = getChatIds();
  if (chatIds.length === 0) {
    console.log('TELEGRAM_CHAT_ID не задан, пропускаем отправку');
    return;
  }
  
  for (const chatId of chatIds) {
    console.log('Отправка в канал: ' + chatId);
    let sent = false;
    
    for (let attempt = 1; attempt <= retries; attempt++) {
      try {
        const url = 'https://api.telegram.org/bot' + process.env.TELEGRAM_BOT_TOKEN + '/sendMessage';
        const postData = JSON.stringify({ 
          chat_id: chatId, 
          text: text, 
          parse_mode: 'HTML',
          disable_web_page_preview: true
        });
        
        await new Promise((resolve, reject) => {
          const req = https.request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) },
            timeout: 30000
          }, (res) => {
            let data = '';
            res.on('data', chunk => data += chunk);
            res.on('end', () => {
              console.log('Telegram ответ:', res.statusCode, data.substring(0, 200));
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
        console.log('Успешно отправлено в канал ' + chatId);
        sent = true;
        break;
      } catch (err) {
        console.log('Попытка ' + attempt + '/' + retries + ' для канала ' + chatId + ' не удалась: ' + err.message);
        if (attempt < retries) {
          console.log('Ждем 5 секунд перед повторной попыткой...');
          await sleep(5000);
        } else {
          console.error('Не удалось отправить в канал ' + chatId + ' после ' + retries + ' попыток');
        }
      }
    }
    
    if (sent) await sleep(2000);
  }
}

async function uploadWithRetry(client, local, remote, retries = 3) {
  for (let i = 0; i < retries; i++) {
    try {
      await client.uploadFrom(local, remote);
      console.log('Файл ' + remote + ' успешно загружен');
      return;
    } catch (e) {
      console.log('Загрузка ' + remote + ' попытка ' + (i + 1) + ' не удалась: ' + e.message);
      if (i < retries - 1) await sleep(3000);
      else throw e;
    }
  }
}

async function downloadWithRetry(client, remote, local, retries = 2) {
  for (let i = 0; i < retries; i++) {
    try {
      await client.downloadTo(local, remote);
      return true;
    } catch (e) {
      console.log('Скачивание ' + remote + ' попытка ' + (i + 1) + ' не удалась: ' + e.message);
      if (i < retries - 1) await sleep(2000);
    }
  }
  return false;
}

async function main() {
  console.log('=========================================');
  console.log('Запуск скрипта:', new Date().toISOString());
  console.log('=========================================');
  
  console.log('Подключение к FTP...');
  const client = new ftp.Client(60000);
  client.ftp.verbose = false;
  
  try {
    await client.access({
      host: process.env.FTP_HOST,
      user: process.env.FTP_USER,
      password: process.env.FTP_PASSWORD,
      secure: false
    });
    console.log('FTP подключен');
    
    const ftpDir = process.env.FTP_DIR;
    if (ftpDir) {
      await client.ensureDir(ftpDir);
    }
    console.log('Рабочая директория FTP: ' + (await client.pwd()));
    
    console.log('Скачивание исходных файлов...');
    await downloadWithRetry(client, 'quotes.json', 'quotes.json');
    await downloadWithRetry(client, 'announcements.json', 'announcements.json');
    await downloadWithRetry(client, 'weekly.json', 'weekly.json');
    
    let settings = { quoteHour: 7, quoteWindow: 2 };
    const settingsLoaded = await downloadWithRetry(client, 'settings.json', 'settings.json');
    if (settingsLoaded) {
      try {
        settings = JSON.parse(fs.readFileSync('settings.json', 'utf8'));
        console.log('Настройки загружены: ' + JSON.stringify(settings));
      } catch (e) {
        console.log('Ошибка парсинга settings.json, используем значение по умолчанию');
      }
    } else {
      console.log('Файл settings.json не найден, используем значение по умолчанию (7:00)');
    }
    
    let quoteHour = parseInt(settings.quoteHour, 10);
    if (isNaN(quoteHour) || quoteHour < 0 || quoteHour > 23) {
      console.log('Неверное значение quoteHour, используем 7:00');
      quoteHour = 7;
    }
    let quoteWindow = parseInt(settings.quoteWindow, 10);
    if (isNaN(quoteWindow) || quoteWindow < 0) quoteWindow = 2;
    console.log('Публикация цитаты: ' + quoteHour + ':00 ±' + quoteWindow + ' ч.');
    
    let state = { 
      lastQuoteDate: '', 
      announcements: {}, 
      weeklySlots: {}, 
      currentQuote: '', 
      currentWeeklyText: '', 
      lastWeeklyDate: '' 
    };
    
    const stateLoaded = await downloadWithRetry(client, 'state.json', 'state.json');
    if (stateLoaded) {
      try {
        state = JSON.parse(fs.readFileSync('state.json', 'utf8'));
        console.log('Состояние загружено, lastQuoteDate: ' + state.lastQuoteDate);
      } catch (e) {
        console.log('Ошибка парсинга state.json, начинаем с чистого листа');
      }
    } else {
      console.log('Файл state.json не найден, начинаем с чистого листа');
    }
    
    let prevSiteData = { quote: '', announcements: [], weekly: '' };
    const siteDataLoaded = await downloadWithRetry(client, 'site-data.json', 'prev-site-data.json');
    if (siteDataLoaded) {
      try {
        prevSiteData = JSON.parse(fs.readFileSync('prev-site-data.json', 'utf8'));
        console.log('Предыдущий site-data загружен');
      } catch (e) {
        console.log('Ошибка парсинга prev site-data.json');
      }
    }
    
    if (!state.currentQuote && prevSiteData.quote) {
      state.currentQuote = prevSiteData.quote;
      console.log('Восстановили currentQuote из site-data');
    }
    if (!state.currentWeeklyText && prevSiteData.weekly) {
      state.currentWeeklyText = prevSiteData.weekly;
      console.log('Восстановили currentWeeklyText из site-data');
    }

    const quotes = JSON.parse(fs.readFileSync('quotes.json', 'utf8'));
    const announcements = JSON.parse(fs.readFileSync('announcements.json', 'utf8'));
    const weekly = JSON.parse(fs.readFileSync('weekly.json', 'utf8'));
    console.log('Загружено: ' + quotes.length + ' цитат, ' + announcements.length + ' объявлений');

    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', { 
        timeZone: 'Europe/Moscow', 
        year: 'numeric', month: '2-digit', day: '2-digit', 
        weekday: 'long', hour: '2-digit', hourCycle: 'h23'
    });
    const parts = formatter.formatToParts(now);
    const get = (type) => parts.find(p => p.type === type).value;

    const today = get('year') + '-' + get('month') + '-' + get('day');
    const currentDay = get('weekday').toLowerCase();
    const currentHour = parseInt(get('hour'), 10);
    
    console.log('=========================================');
    console.log('[ВРЕМЯ] Дата (МСК): ' + today);
    console.log('[ВРЕМЯ] День недели: ' + currentDay);
    console.log('[ВРЕМЯ] Час: ' + currentHour);
    console.log('[ВРЕМЯ] Цитата: ' + quoteHour + ':00 (±' + quoteWindow + ' ч)');
    console.log('=========================================');

    let siteData = { quote: '', announcements: [], weekly: '' };

    console.log('--- Проверка цитаты ---');
    if (state.lastQuoteDate !== today) {
      const hourDiff = Math.abs(currentHour - quoteHour);
      console.log('[ЦИТАТА] Сегодня не публиковалась. Разница часов: ' + hourDiff + ', допуск: ' + quoteWindow);
      if (hourDiff <= quoteWindow) {
        if (quotes.length > 0) {
          const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
          console.log('[ЦИТАТА] Публикуем: ' + randomQuote.substring(0, 60));
          await sendTelegram('<b>Цитата дня:</b>\n\n' + randomQuote);
          state.lastQuoteDate = today;
          state.currentQuote = randomQuote;
          siteData.quote = randomQuote;
          await sleep(3000);
        } else {
          console.log('[ЦИТАТА] Список цитат пуст');
        }
      } else {
        console.log('[ЦИТАТА] Окно не подходящее. Ждём ' + quoteHour + ':00 МСК.');
        siteData.quote = state.currentQuote || prevSiteData.quote || '';
      }
    } else {
      siteData.quote = state.currentQuote || prevSiteData.quote || '';
      console.log('[ЦИТАТА] Сегодня уже публиковалась, на сайте: ' + siteData.quote.substring(0, 60));
    }

    console.log('--- Проверка объявлений ---');
    const currentTimestamp = Math.floor(now.getTime() / 1000);
    for (const ann of announcements) {
      const annId = ann.id || ann.text.substring(0, 30);
      if (!state.announcements[annId]) {
        state.announcements[annId] = { startTime: currentTimestamp, expired: false };
        console.log('[ОБЪЯВЛЕНИЕ] Новое: ' + annId);
        await sendTelegram(ann.text);
        await sleep(3000);
      }
      const annState = state.announcements[annId];
      const ttl = ann.ttlHours || 0;
      if (ttl > 0 && (currentTimestamp - annState.startTime) > (ttl * 3600)) {
        if (!annState.expired) {
          annState.expired = true;
          console.log('[ОБЪЯВЛЕНИЕ] Истёк срок: ' + annId);
        }
      }
      if (!annState.expired) {
        siteData.announcements.push(ann.text);
      }
    }
    console.log('[ОБЪЯВЛЕНИЯ] Активных на сайте: ' + siteData.announcements.length);

    console.log('--- Проверка расписания ---');
    if (weekly[currentDay]) {
      console.log('[РАСПИСАНИЕ] День ' + currentDay + ', слоты: ' + Object.keys(weekly[currentDay]).join(', '));
      
      let latestText = '';
      let publishedCount = 0;
      
      for (const hourStr in weekly[currentDay]) {
        const slotHour = parseInt(hourStr, 10);
        const slotId = today + '_' + currentDay + '_' + slotHour;
        
        const isMatching = currentHour === slotHour;
        const isPublished = !!state.weeklySlots[slotId];
        console.log('[СЛОТ ' + slotHour + ':00] Совпадает час: ' + isMatching + ', уже было: ' + isPublished);
        
        if (isMatching && !isPublished) {
          let text = weekly[currentDay][hourStr];
          text = text.replace(/\[.*?\]/g, '').trim();
          
          console.log('[СЛОТ ' + slotHour + ':00] Публикуем');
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
        state.lastWeeklyDate = today;
      } else {
        siteData.weekly = state.currentWeeklyText || prevSiteData.weekly || '';
        console.log('[РАСПИСАНИЕ] Используем сохранённое');
      }
    } else {
      siteData.weekly = state.currentWeeklyText || prevSiteData.weekly || '';
      console.log('[РАСПИСАНИЕ] Для дня ' + currentDay + ' нет записей, используем сохранённое');
    }

    fs.writeFileSync('site-data.json', JSON.stringify(siteData, null, 2));
    fs.writeFileSync('state.json', JSON.stringify(state, null, 2));
    
    console.log('--- Загрузка на FTP ---');
    await uploadWithRetry(client, 'site-data.json', 'site-data.json');
    await uploadWithRetry(client, 'state.json', 'state.json');
    
    console.log('=========================================');
    console.log('Успешно завершено');
    console.log('=========================================');
  } catch (err) {
    console.error('Ошибка: ' + err.message);
    process.exit(1);
  } finally {
    client.close();
  }
}

main().catch(err => {
  console.error('FATAL ERROR: ' + err.message);
  process.exit(1);
});