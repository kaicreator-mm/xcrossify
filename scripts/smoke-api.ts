import app from '../apps/api/src/index.js';

async function main(): Promise<void> {
  const res = await app.request('/api/subjects/nonexistent/current');
  console.log('current status:', res.status, await res.text());

  const t = await app.request('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: '黑芝麻报价多少',
      sceneId: 'market-inquiry',
      sourceLang: 'zh',
      targetLang: 'my',
      clientRef: 'smoke-1',
    }),
  });
  console.log('translate status:', t.status, (await t.text()).slice(0, 200));
}

void main();
