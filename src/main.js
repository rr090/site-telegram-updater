// src/main.js
const https = require('https');
const http = require('http');

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    const client = url.startsWith('https') ? https : http;
    client.get(url, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try { resolve(JSON.parse(data)); } 
        catch (e) { reject(e); }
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
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(postData) }
    };
    const req = client.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => resolve(data));
    });
    req.on('error', reject);
    req.write(postData);
    req.end();
  });
}

async function sendTelegram(text) {
  const url = `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`;
  await postJson(url, { chat_id: process.env.TELEGRAM_CHAT_ID, text: text });
}

async function main() {
  const quotes = await fetchJson(process.env.SOURCE_QUOTES_URL);
  const announcements = await fetchJson(process.env.SOURCE_ANNOUNCEMENTS_URL);
  const weekly = await fetchJson(process.env.SOURCE_WEEKLY_URL);
  
  const stateUrl = `${process.env.API_BASE_URL}/api/state.php?action=get&secret=${process.env.API_SECRET}`;
  let state = await fetchJson(stateUrl);
  if (!state) state = { lastQuoteDate: '', announcements: {}, weeklySlots: {} };

  const now = new Date();
  const today = now.toISOString().split('T')[0];
  const currentDay = now.toLocaleDateString('en-US', { weekday: 'long' }).toLowerCase();
  const currentHour = now.getHours();
  const currentTimestamp = Math.floor(now.getTime() / 1000);

  let siteData = { quote: '', announcements: [], weekly: '' };

  if (state.lastQuoteDate !== today) {
    const randomQuote = quotes[Math.floor(Math.random() * quotes.length)];
    siteData.quote = randomQuote;
    await sendTelegram(`Цитата дня:\n\n${randomQuote}`);
    state.lastQuoteDate = today;
  } else {
    siteData.quote = state.currentQuote || '';
  }

  for (const ann of announcements) {
    const annId = ann.id || ann.text.substring(0, 20);
    if (!state.announcements[annId]) {
      state.announcements[annId] = { startTime: currentTimestamp };
      await sendTelegram(`Объявление:\n\n${ann.text}`);
    }
    const startTime = state.announcements[annId].startTime;
    const ttl = ann.ttlHours || 0;
    const isExpired = ttl > 0 && (currentTimestamp - startTime) > (ttl * 3600);
    
    if (!isExpired) {
      siteData.announcements.push(ann.text);
    } else {
      delete state.announcements[annId];
    }
  }

  const slotId = `${currentDay}_${currentHour}`;
  if (weekly[currentDay] && weekly[currentDay][currentHour] && !state.weeklySlots[slotId]) {
    let text = weekly[currentDay][currentHour];
    text = text.replace(/\[.*?\]/g, '').trim();
    siteData.weekly = text;
    await sendTelegram(`Расписание:\n\n${text}`);
    state.weeklySlots[slotId] = true;
  } else if (state.currentWeeklyDay === currentDay) {
    siteData.weekly = state.currentWeeklyText || '';
  }

  state.currentQuote = siteData.quote;
  state.currentWeeklyDay = currentDay;
  state.currentWeeklyText = siteData.weekly;
  
  await postJson(`${process.env.API_BASE_URL}/api/state.php?action=set&secret=${process.env.API_SECRET}`, state);
  await postJson(`${process.env.API_BASE_URL}/api/update.php?secret=${process.env.API_SECRET}`, siteData);
  
  console.log('Publishing completed successfully.');
}

main().catch(console.error);