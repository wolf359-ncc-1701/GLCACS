// Fixed-view hardware drawings. Labels and link state come from the current grant.
const rail = (x, y, count, step, w, h) =>
  Array.from(
    { length: count },
    (_, i) => `<rect x="${x + i * step}" y="${y}" width="${w}" height="${h}"/>`
  ).join('');
const drawings = {
  desktop: `<path d="M-88 -55H88V41H-88Z M-82 -49H82V32H-82Z M-10 41V49L-31 54V56H31V54L10 49V41"/>
    <g class="fill">${rail(50, 35, 6, 5, 3, 2)}<rect x="-79" y="-46" width="20" height="74"/><rect x="-55" y="-46" width="130" height="6"/><path d="M-55 -36H17V25H-55Z" opacity=".3"/></g>
    <path d="M-53 20H12M-48 -30V17M-39 0h10l7-19 7 31 7-21 4 9h12 M23 -32H74M23 -21H64M23 -10H73M23 15H75M23 22H69"/>
    <g class="fill">${rail(24, -2, 9, 6, 4, 9)}${rail(-47, -36, 12, 5, 3, 2)}</g>`,
  mac: `<rect x="-74" y="-51" width="148" height="93" rx="6"/><path d="M-69 38V-46H-11L-8 -42H8L11 -46H69V38ZM-74 43H74L89 49V52Q84 55 76 55H-76Q-84 55-89 52V49ZM-87 49H-14L-11 51H11L14 49H87"/>
    <g class="fill"><rect x="-63" y="-37" width="126" height="6"/><rect x="-63" y="-27" width="39" height="60" opacity=".5"/>${rail(-18, -26, 12, 7, 5, 4)}</g>
    <path d="M-59 -21H-28M-59 -10H-35M-59 1H-28M-59 12H-35M-59 23H-28M-17 -11L-10 -6L-17 -1M-5 0H15M-17 10H47M-17 20H58M-17 30H35"/>`,
  phone: `<rect x="-31" y="-59" width="62" height="118" rx="9"/><rect x="-27" y="-54" width="54" height="108" rx="6"/>
    <path d="M-9 -49H9M-10 48H10 M-34 -29V-14M-34 -9V2M34 -17V6M-20 -13H16M-20 -4H9M-20 6H20M-20 16H12"/>
    <g class="fill"><rect x="-21" y="-40" width="42" height="18"/>${rail(-21, 25, 4, 11, 9, 12)}</g>`,
};
let previous = '';
export function drawDiagram(root, devices, selected) {
  const visible =
    devices.length <= 3
      ? devices
      : [
          devices.find((d) => d.id === selected),
          ...devices.filter((d) => d.id !== selected).slice(0, 2),
        ].filter(Boolean);
  const key = JSON.stringify([selected, visible.map((d) => [d.id, d.label, d.platform, d.online])]);
  if (previous === key) return;
  previous = key;
  const groups = visible.map((device, i) => {
    const x = 340 + (i - (visible.length - 1) / 2) * 211;
    const type = /android|phone|dn2101/i.test(device.platform + ' ' + device.id)
      ? 'phone'
      : /darwin|mac/i.test(device.platform + ' ' + device.id)
        ? 'mac'
        : 'desktop';
    const state = !device.online ? 'down' : device.id === selected ? 'target' : 'up';
    const link = `M340 35V46H${x}V74`;
    return `<g class="${state}" data-part="${type}"><path class="wire" d="${link}"/><path class="flow" d="${link}"/>
      <g transform="translate(${x} 141)"><path class="brackets" d="M-95 -43V-65H-73M73 -65H95V-43M-95 43V65H-73M73 65H95V43"/>
      ${drawings[type]}<g class="fill"><rect x="-95" y="76" width="5" height="9"/>${rail(69, 76, 6, 4.6, 3, 9)}</g>
      <text y="87" x="0" text-anchor="middle"></text></g></g>`;
  });
  root.innerHTML = `<svg viewBox="0 0 680 242" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs><pattern id="dot-grid" patternUnits="userSpaceOnUse" width="16" height="16"><path d="M0 0H3M0 0V3" stroke="#2a7193" stroke-width="1" opacity=".58"/></pattern></defs>
  <rect width="680" y="6" height="226" fill="url(#dot-grid)" stroke="none"/>
  <g class="datum"><path d="M34 25H262L276 12H306M646 25H418L404 12H374M290 24H315M365 24H390"/>
  <g class="fill">${rail(35, 16, 9, 6, 3, 5)}${rail(594, 16, 9, 6, 3, 5)}<rect x="320" y="9" width="40" height="25" rx="5" opacity=".3"/></g>
  <rect x="320" y="9" width="40" height="25" rx="5"/><path d="M323 22H357"/><g class="fill">${rail(327, 14, 6, 5, 3, 4)}${rail(327, 26, 6, 5, 3, 4)}</g></g>${groups.join('')}</svg>`;
  root.querySelectorAll('text').forEach((node, i) => {
    const d = visible[i];
    node.textContent = String(d.label || d.id)
      .replace(/^Android\s*\(DSH Go\)$/i, 'Android')
      .slice(0, 12)
      .toUpperCase();
  });
}
