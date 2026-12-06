const https = require('https');
const http = require('http');

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client = urlObj.protocol === 'https:' ? https : http;
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      method: 'GET',
      headers: { 'User-Agent': USER_AGENT, 'Accept': 'application/json' }
    };
    
    client.get(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { 
          // Если пришел не JSON (например, HTML-заглушка от хостинга), это вызовет ошибку, что нам и нужно для отладки
          resolve(JSON.parse(data)); 
        } catch (e) { 
          reject(new Error(`Failed to parse JSON from ${url}. Response starts with: ${data.substring(0, 100)}`)); 
        }
      });
    }).on('error', reject);
  });
}

function postJson(url, payload) {
  return new Promise((resolve, reject) => {
    const urlObj = new URL(url);
    const client = urlObj.protocol === 'https:' ? https : http;
    const postData = JSON.stringify(payload);
    const options = {
      hostname: urlObj.hostname,
      port: urlObj.port,
      path: urlObj.pathname + urlObj.search,
      method: 'POST',
      headers: { 
        'User-Agent': USER_AGENT,
        'Content-Type': 'application/json', 
        'Content-Length': Buffer.byteLength(postData),
        'X-API-Secret': process.env.API_SECRET // Передаем секрет в заголовке, это безопаснее, чем в URL
      }
    };
    
    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data);
        } else {
          reject(new Error(`HTTP ${res.statusCode}: ${data.substring(0, 200)}`));
        }
      });
    });
    
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

async function sendTelegram(text) {
  const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  await postJson(url, { chat_id: process.env.TELEGRAM_CHAT_ID, text: text, parse_mode: 'HTML' });
}

async function main() {
  console.log('Starting fetch...');
  const quotes = await fetchJson(process.env.SOURCE_QUOTES_URL);
  const announcements = await fetchJson(process.env.SOURCE_ANNOUNCEMENTS_URL);
  const weekly = await fetchJson(process.env.SOURCE_WEEKLY_URL);
  
  console.log('Fetching state...');
  const stateUrl = `${process.env.API_BASE_URL}/api/state.php?action=get`;
  let state = {};
  try {
    state = await fetchJson(stateUrl);
  } catch (e) {
    console.log('State fetch failed or empty, starting fresh:', e.message);
    state = { lastQuoteDate: '', announcements: {}, weeklySlots: {} };
  }

  const now = new Date();
  const today = now.toISOString().split('T')[0];
  const currentDay = now.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
  const currentHour = now.getHours();
  const currentTimestamp = Math.floor(now.getTime() / 1000);

  let siteData = { quote: '', announcements: [], weekly: '' };

  // 1. Цитаты
  if (state.lastQuoteDate !== today) {
    const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
    siteData.quote = randomQuote;
    await sendTelegram(`<b>Цитата дня:</b>\n\n${randomQuote}`);
    state.lastQuoteDate = today;
    state.currentQuote = randomQuote;
  } else {
    siteData.quote = state.currentQuote || '';
  }

  // 2. Объявления
  for (const ann of announcements) {
    const annId = ann.id || ann.text.substring(0, 30);
    
    // Если объявления еще нет в состоянии, добавляем его и шлем в ТГ
    if (!state.announcements[annId]) {
      state.announcements[annId] = { startTime: currentTimestamp, expired: false };
      await sendTelegram(`<b>Объявление:</b>\n\n${ann.text}`);
    }
    
    const annState = state.announcements[annId];
    const ttl = ann.ttlHours || 0;
    
    // Проверяем, не истекло ли время
    if (ttl > 0 && (currentTimestamp - annState.startTime) > (ttl * 3600)) {
      annState.expired = true; // Помечаем как истекшее, чтобы не слать снова
    }
    
    // Добавляем на сайт только если не истекло
    if (!annState.expired) {
      siteData.announcements.push(ann.text);
    }
  }

  // 3. Недельное расписание
  // Добавляем дату к слоту, чтобы он сбрасывался каждую неделю (например: 2023-10-25_wednesday_12)
  const slotId = `${today}_${currentDay}_${currentHour}`;
  
  if (weekly[currentDay] && weekly[currentDay][currentHour] && !state.weeklySlots[slotId]) {
    let text = weekly[currentDay][currentHour];
    // Удаляем служебные метки в квадратных скобках
    text = text.replace(/\[.*?\]/g, '').trim();
    
    siteData.weekly = text;
    await sendTelegram(`<b>Расписание:</b>\n\n${text}`);
    state.weeklySlots[slotId] = true;
    state.currentWeeklyText = text;
  } else if (state.currentWeeklyText && state.lastWeeklyDate === today) {
    siteData.weekly = state.currentWeeklyText;
  }
  
  state.lastWeeklyDate = today;
  
  console.log('Updating state on server...');
  await postJson(`${process.env.API_BASE_URL}/api/state.php?action=set`, state);
  
  console.log('Updating site data on server...');
  await postJson(`${process.env.API_BASE_URL}/api/update.php`, siteData);
  
  console.log('Publishing completed successfully.');
}

main().catch(err => {
  console.error('FATAL ERROR:', err);
  process.exit(1);
});