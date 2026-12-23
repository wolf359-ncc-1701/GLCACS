import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const names = ['activity', 'bot', 'check', 'circle-alert', 'clock', 'copy', 'history', 'laptop', 'monitor', 'paperclip', 'play', 'plug-zap', 'refresh-cw', 'search', 'send', 'smartphone', 'square', 'terminal', 'wifi-off'];
function pascal(name) {
  return name.replace(/(^|-)(.)/g, (_, __, c) => c.toUpperCase());
}
const entries = [];
for (const name of names) {
  const file = path.join(root, 'node_modules', 'lucide', 'dist', 'esm', 'icons', `${name}.js`);
  const mod = await import(pathToFileURL(file).href);
  entries.push(`  ${pascal(name)}: ${JSON.stringify(mod.default)}`);
}
const source = `// Generated from Lucide icon definitions (ISC License).
const ICONS = {
${entries.join(',\n')}
};
const NS = 'http://www.w3.org/2000/svg';
function nodeToDom([tag, attrs, children]) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, String(v));
  for (const child of children || []) el.appendChild(nodeToDom(child));
  return el;
}
export function mountIcons(root = document) {
  for (const slot of root.querySelectorAll('i[data-lucide]')) {
    const name = slot.getAttribute('data-lucide').replace(/(^|-)(.)/g, (_, __, c) => c.toUpperCase());
    const def = ICONS[name];
    if (!def) continue;
    const svg = nodeToDom(def);
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('aria-hidden', 'true');
    for (const attr of slot.attributes) {
      if (attr.name !== 'data-lucide') svg.setAttribute(attr.name, attr.value);
    }
    svg.setAttribute('class', 'lucide ' + (slot.getAttribute('class') || ''));
    slot.replaceWith(svg);
  }
}
`;
fs.writeFileSync(path.join(root, 'src', 'public', 'lucide-subset.js'), source);
