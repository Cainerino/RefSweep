const pinHosts = ['hu.pinterest.com', 'www.pinterest.com', 'pinterest.com'];
export const pinOrigins = [...pinHosts,'i.pinimg.com'].map(host => 'https://'+host+'/*');
export const pinTabs = pinHosts.map(host => 'https://'+host+'/pin/*');

export function identify(value, pins = false) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  let m;
  if (url.hostname === 'civitai.red' && (m = /^\/images\/([0-9]{1,22})\/?$/.exec(url.pathname)))
    return {site:'civitai',id:m[1]};
  if (pins && pinHosts.includes(url.hostname) &&
      (m = /^\/pin\/([0-9]{1,22})\/?$/.exec(url.pathname))) return {site:'pinterest',id:m[1]};
  return null;
}

export function groupTabs(tabs, pins) {
  const map = new Map();
  for (const tab of tabs) {
    const key = identify(tab.url, pins);
    if (!key || tab.pendingUrl && tab.pendingUrl !== tab.url) continue;
    const stem = key.site + '-' + key.id;
    if (!map.has(stem)) map.set(stem, {...key,stem,tabs:[]});
    map.get(stem).tabs.push(tab);
  }
  return [...map.values()];
}

export function allowed(src, site, redirected = false) {
  try {
    const u = new URL(src);
    const hosts = site === 'civitai' ? ['image.civitai.com','image.civitai.red','civitai.red'] : ['i.pinimg.com'];
    if (redirected && site === 'civitai') hosts.push('blobs-b2.civitai.com');
    return u.protocol === 'https:' && !u.port && !u.username && !u.password && hosts.includes(u.hostname)
      && !/(?:avatar|profile_pic|\/user\/|\/favicons?|\/user-avatars\/|blur=|blurhash)/i.test(u.pathname);
  } catch { return false; }
}

export function format(bytes) {
  const s = String.fromCharCode(...bytes.slice(0,32));
  if (s.startsWith('\xff\xd8\xff')) return 'jpg';
  if (s.startsWith('\x89PNG\r\n\x1a\n')) return 'png';
  if (/^GIF8[79]a/.test(s)) return 'gif';
  if (s.startsWith('RIFF') && s.slice(8,12) === 'WEBP') return 'webp';
  if (/^ftyp(avi[fs])/.test(s.slice(4))) return 'avif';
  throw Error('Not a supported image');
}

// Runs in an isolated extension world. Never read credentials or page scripts.
export function inspectImage(site, id, expectedHost) {
  const path = site === 'civitai' ? '/images/' : '/pin/';
  if (location.protocol !== 'https:' || location.port || location.hostname !== expectedHost ||
      location.pathname.replace(/\/$/,'') !== path + id) return {error:'Tab changed'};
  function area(node) {
    const r = node.getBoundingClientRect();
    return Math.max(0, Math.min(innerWidth,r.right)-Math.max(0,r.left)) *
           Math.max(0, Math.min(innerHeight,r.bottom)-Math.max(0,r.top));
  }
  const og = document.querySelector('meta[property="og:image"]')?.content;
  function pinFile(value) {
    try {
      const u=new URL(value);
      if (u.origin==='https://i.pinimg.com' && !u.username && !u.password)
        return u.pathname.split('/').pop();
    } catch {}
    return '';
  }
  const ogURL = document.querySelector('meta[property="og:url"]')?.content;
  const metaPin = ogURL?.match(/^https:\/\/[^/]+\/pin\/(\d+)(?:[/?#]|$)/)?.[1];
  const ogFile = site==='pinterest' && (!metaPin || metaPin===id) ? pinFile(og) : '';
  const items = [];
  for (const img of document.images) {
    const src = img.currentSrc || img.src;
    const pixels = area(img);
    if (!img.complete || Math.min(img.naturalWidth,img.naturalHeight)<140 ||
        pixels < 18000 || !src || img.closest('header,nav,footer,[aria-hidden=true]')) continue;
    if (!img.checkVisibility({opacityProperty:true,visibilityProperty:true})) continue;
    let obscured = false;
    for (let n=img;n;n=n.parentElement) {
      if (getComputedStyle(n).filter.includes('blur(')) { obscured=true; break; }
    }
    if (obscured) continue;
    const link = img.closest('a[href]')?.pathname || '';
    if (link && /^\/(pin|images)\//.test(link) && link.replace(/\/$/,'') !== path+id) continue;
    const mainPin = site==='pinterest' && img.closest('[data-test-id="pin-closeup-image"],[data-test-id="closeup-image"]');
    const file = site==='pinterest' && pinFile(src);
    if (site === 'pinterest' && (!file || (!mainPin && file!==ogFile))) continue;
    let score = pixels;
    if (src === og) score *= 3;
    if (mainPin) score *= 4;
    if (img.closest('[role="dialog"]')) score *= 2;
    const candidates = [src];
    if (site === 'pinterest') {
      const larger = img.srcset.split(',').map(p=>p.trim().split(/\s+/))
        .filter(([u])=>pinFile(u)===file).sort((a,b)=>parseFloat(b[1])-parseFloat(a[1]));
      if (file===ogFile) candidates.push(og);
      candidates.push(...larger.map(([u])=>u));
      // Only use renditions that the pin itself advertises.
      const size = u => {
        const key=new URL(u).pathname.split('/')[1];
        if (key==='originals')return Number.MAX_SAFE_INTEGER;
        return Number(key.match(/^(\d+)x/)?.[1]) || (u===src ? img.naturalWidth : 0);
      };
      candidates.sort((a,b)=>size(b)-size(a));
    }
    items.push({score,pixels,candidates:[...new Set(candidates)]});
  }
  items.sort((a,b)=>b.score-a.score);
  const video = [...document.querySelectorAll('video')].some(v=>{
    if (!v.checkVisibility({opacityProperty:true,visibilityProperty:true})) return false;
    const link=v.closest('a[href]')?.pathname || '';
    if(site==='pinterest' && link.startsWith('/pin/') && link.replace(/\/$/,'') !== path+id)return false;
    return area(v)>Math.max(items[0]?.pixels||0,18000);
  });
  if (video) return {error:'Video tab'};
  if (!items.length) return {error:'No loaded main image'};
  if (items[1] && items[0].score < items[1].score*1.12 && items[0].candidates[0]!==items[1].candidates[0])
    return {error:'Ambiguous images'};
  return {urls:items[0].candidates};
}
