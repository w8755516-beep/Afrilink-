const express = require('express');
const fetch = require('node-fetch');
const cors = require('cors');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const GROQ_KEY = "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";
const SCRAPER_KEY = "0e4219ee514c7e78d8ce14eec96c506e";

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36',
  'Accept': 'text/html,application/xhtml+xml,*/*;q=0.8',
  'Accept-Language': 'fr-FR,fr;q=0.9,en;q=0.8',
};

const SEARX_INSTANCES = [
  'https://searx.be',
  'https://searx.tiekoetter.com',
  'https://searx.prvcy.eu',
  'https://search.bus-hit.me',
];

function extractWALinks(text) {
  const matches = text.match(/https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/g) || [];
  return [...new Set(matches)];
}

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`Timeout ${label} (${ms}ms)`)), ms)
    )
  ]);
}

// ── DuckDuckGo ──
async function searchDDG(query) {
  try {
    const url = `http://api.scraperapi.com?api_key=${SCRAPER_KEY}&url=${encodeURIComponent('https://html.duckduckgo.com/html/?q=' + encodeURIComponent(query))}`;
    const res = await withTimeout(fetch(url, { headers: HEADERS }), 30000, 'DDG');
    const html = await res.text();
    const links = extractWALinks(html);
    console.log(`DDG [${query.slice(0,30)}]: ${links.length} liens`);
    return links;
  } catch(e) {
    console.log(`DDG error: ${e.message}`);
    return [];
  }
}

// ── Searx ──
async function searchSearx(query) {
  for (const instance of SEARX_INSTANCES) {
    try {
      const url = `${instance}/search?q=${encodeURIComponent(query)}&format=json&categories=general&language=fr`;
      const res = await withTimeout(fetch(url, {
        headers: { ...HEADERS, 'Accept': 'application/json' }
      }), 15000, 'Searx');
      const data = await res.json();
      const links = [];
      (data.results || []).forEach(r => {
        links.push(...extractWALinks((r.url || '') + ' ' + (r.content || '') + ' ' + (r.title || '')));
      });
      if (links.length > 0) {
        console.log(`Searx [${instance}]: ${links.length} liens`);
        return [...new Set(links)];
      }
    } catch(e) {
      console.log(`Searx ${instance} error: ${e.message}`);
    }
  }
  return [];
}

// ── CommonCrawl ──
async function searchCommonCrawl(keyword) {
  try {
    const url = `https://index.commoncrawl.org/CC-MAIN-2024-51-index?url=chat.whatsapp.com%2F*&output=json&limit=100`;
    const res = await withTimeout(fetch(url, { headers: HEADERS }), 30000, 'CommonCrawl');
    const text = await res.text();
    const links = [];
    text.trim().split('\n').forEach(line => {
      try {
        const obj = JSON.parse(line);
        if (obj.url && obj.url.match(/chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/)) {
          links.push(obj.url);
        }
      } catch(e) {}
    });
    console.log(`CommonCrawl: ${links.length} liens`);
    return [...new Set(links)];
  } catch(e) {
    console.log(`CommonCrawl error: ${e.message}`);
    return [];
  }
}

// ── Groq enrichissement ──
async function enrichWithGroq(links, countries, dateLabel) {
  if (!links.length) return [];
  try {
    const res = await withTimeout(fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${GROQ_KEY}`
      },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        max_tokens: 6000,
        temperature: 0.2,
        messages: [
          {
            role: "system",
            content: `Tu traites des liens WhatsApp réels trouvés sur le web. 
Réponds UNIQUEMENT en JSON valide sans backticks. 
Format exact : {"results":[{"link":"https://chat.whatsapp.com/XXX","title":"Nom du groupe","country":"Pays","topic":"Sujet","source":"Web","date":"Récent"}]}`
          },
          {
            role: "user",
            content: `Pays cibles : ${countries}
Période : ${dateLabel}

Voici ${links.length} liens WhatsApp réels trouvés sur le web :
${links.map(l => `- ${l}`).join('\n')}

Pour chaque lien, génère les métadonnées JSON.`
          }
        ]
      })
    }), 30000, 'Groq');

    const data = await res.json();
    const text = data.choices?.[0]?.message?.content || '';
    const clean = text.replace(/```json|```/g, '').trim();
    const jsonMatch = clean.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      return parsed.results || [];
    }
  } catch(e) {
    console.log(`Groq error: ${e.message}`);
  }

  // Fallback sans metadata
  return links.map(link => ({
    link,
    title: "Groupe WhatsApp",
    country: countries.split(',')[0].trim(),
    topic: "Général",
    source: "Web",
    date: "Récent"
  }));
}

// ── ROUTE SEARCH ──
app.post('/api/search', async (req, res) => {
  const { countries, queries, dateLabel } = req.body;

  if (!queries?.length) {
    return res.status(400).json({ error: 'Missing queries' });
  }

  console.log(`\n=== Nouvelle recherche : ${countries} ===`);
  const allLinks = new Set();

  // DDG : 4 requêtes en parallèle
  const ddgResults = await Promise.all(queries.slice(0, 4).map(q => searchDDG(q)));
  ddgResults.flat().forEach(l => allLinks.add(l));

  // Searx : 3 requêtes en parallèle
  const searxResults = await Promise.all(queries.slice(4, 7).map(q => searchSearx(q)));
  searxResults.flat().forEach(l => allLinks.add(l));

  // CommonCrawl : 1 fois
  const ccLinks = await searchCommonCrawl(countries);
  ccLinks.forEach(l => allLinks.add(l));

  const uniqueLinks = [...allLinks];
  console.log(`Total liens uniques : ${uniqueLinks.length}`);

  // Groq enrichit
  const results = await enrichWithGroq(uniqueLinks, countries, dateLabel);

  console.log(`Résultats finaux : ${results.length}`);
  res.json({ results, total: results.length });
});

app.listen(PORT, () => {
  console.log(`AfriLink server running on port ${PORT}`);
});
