// The icon set: one 16px grid, 1.25 stroke, square caps, miter joins.
//
// Every glyph is drawn with `stroke: currentColor` and no fill, so an icon
// takes the colour of the row or button it sits in - which is how a selected
// row's icon turns accent, a blocked one turns red, and both themes work
// without a single icon being told which theme it is in.

const PATHS = {
  // things in the plan
  page:      '<rect x="1.5" y="4" width="13" height="8"/>',
  area:      '<rect x="2.5" y="2.5" width="11" height="11"/>'
             + '<path d="M2.5 5.5h2M2.5 10.5h2M11.5 5.5h2M11.5 10.5h2"/>',
  quad:      '<path d="M2.5 4.2 13.5 2.6v9.4L2.5 13.4Z"/>',
  rect:      '<rect x="2.5" y="3.5" width="11" height="9"/>',
  cad:       '<path d="m8 1 6 3.5v7L8 15l-6-3.5v-7ZM2 4.5 8 8l6-3.5M8 8v7"/>',
  photo:     '<rect x="1.5" y="2.5" width="13" height="11"/><circle cx="5.3" cy="6" r="1.1"/><path d="m2.5 12 4-4 2.1 2 2.2-3 3.2 4"/>',
  svg:       '<path d="M2 12c3-8 8 4 12-6"/>',
  text:      '<path d="M3 3.5h10M8 3.5v9"/>',
  gen:       '<path d="M11.4 8a3.4 3.4 0 1 1-3.4-3.4"/>'
             + '<path d="M8 1.6a6.4 6.4 0 1 0 6.4 6.4"/>',
  merged:    '<rect x="2.4" y="2.4" width="8" height="8"/>'
             + '<rect x="5.6" y="5.6" width="8" height="8"/>',

  // state
  plotted:   '<path d="M1.6 8s2.4-3.8 6.4-3.8S14.4 8 14.4 8s-2.4 3.8-6.4 3.8S1.6 8 1.6 8Z"/>'
             + '<circle cx="8" cy="8" r="1.7"/>',
  excluded:  '<path d="M1.6 6s2.4 3.8 6.4 3.8S14.4 6 14.4 6M3.3 8l-1.4 1.5m4.2.1-.6 2m4.3-2 .6 2m2.2-3.6 1.4 1.5"/>',
  set:       '<path d="M3 8.4 6.4 11.8 13 4.6"/>',
  blocked:   '<path d="M8 2.6 14.6 13.4H1.4Z"/><path d="M8 6.6v3.4M8 11.7v.3"/>',
  coupled:   '<rect x="3.5" y="7" width="9" height="6.4"/>'
             + '<path d="M5.6 7V5a2.4 2.4 0 0 1 4.8 0v2"/>',

  // the machine
  home:      '<path d="M2.5 7.5 8 3l5.5 4.5"/><path d="M4 7.5v6h8v-6"/>',
  position:  '<circle cx="8" cy="8" r="4.2"/>'
             + '<path d="M8 0.8v2.6M8 12.6v2.6M0.8 8h2.6M12.6 8h2.6"/>',
  pen:       '<path d="M8 2.6 11 8v4.4H5V8Z"/><path d="M8 12.4v1.6"/>',
  motors:    '<path d="M8 2.4v5"/><path d="M4.5 4.9a5 5 0 1 0 7 0"/>',
  connected: '<path d="M6.4 9.6 9.6 6.4"/>'
             + '<path d="M9.2 4.6 10.6 3.2a2.7 2.7 0 0 1 3.8 3.8L13 8.4"/>'
             + '<path d="M6.8 11.4 5.4 12.8a2.7 2.7 0 0 1-3.8-3.8L3 7.6"/>',

  // actions
  duplicate: '<path d="M10.5 3V1.5h-9v9H3"/><rect x="5" y="5" width="9.5" height="9.5"/><path d="M7.3 9.8h4.8m-2.4-2.4v4.8"/>',
  dismiss:   '<path d="m3 3 10 10M3 13 13 3"/>',
  ungroup:   '<rect x="1.5" y="2" width="5" height="5"/><rect x="9.5" y="9" width="5" height="5"/>',
  group:     '<path d="M1.5 5V1.5H5m6 0h3.5V5m0 6v3.5H11m-6 0H1.5V11"/><rect x="4" y="4" width="4" height="4"/><rect x="8" y="8" width="4" height="4"/>',
  exportSvg: '<path d="M3 6V1.5h7L13 4.5V6M10 1.5v3h3M8 6v6m-3-3 3 3 3-3M2 12v2.5h12V12"/>',
  saveCollection: '<rect x="1" y="1.5" width="4.5" height="3"/><rect x="8" y="1" width="4" height="2.8"/><rect x="1.3" y="7.4" width="3.2" height="4.7"/>'
                + '<path d="M6.6 6h6.1l2.2 2.2v6.6H6.6Z"/>'
                + '<path d="M8.6 6v3h3.2V6M8.6 14.8v-3.5h4.3v3.5"/>',
  rename:    '<path d="M11.4 2.4 13.6 4.6 5 13.2H2.8v-2.2Z"/>',
  delete:    '<path d="M3 4.4h10"/><path d="M5.6 4.4V2.8h4.8v1.6"/>'
             + '<path d="M4.4 4.4 5 13.4h6l.6-9"/>',
  add:       '<path d="M8 3v10M3 8h10"/>',
  plot:      '<path d="M4 2.6 13 8l-9 5.4Z"/>',
  stop:      '<rect x="3.5" y="3.5" width="9" height="9"/>',
  project:   '<path d="M2 3.5h4.5L8 5.5h6v8H2Z"/>',
  settings:  '<path d="M2.5 5.5h11M2.5 10.5h11"/><path d="M6 3.4v4.2M10.4 8.4v4.2"/>',
  menu:      '<path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11"/>',

  // direction
  up:        '<path d="M4 9.5 8 5.5 12 9.5"/>',
  down:      '<path d="M4 6.5 8 10.5 12 6.5"/>',
  left:      '<path d="M9.5 4 5.5 8 9.5 12"/>',
  right:     '<path d="M6.5 4 10.5 8 6.5 12"/>',
  // the disclosure triangle: filled, because it is a control rather than a thing
  closed:    '<path d="M5 4 11 8 5 12Z" fill="currentColor" stroke="none"/>',
  open:      '<path d="M4 5 12 5 8 11.5Z" fill="currentColor" stroke="none"/>',
};

// Parsed once each. Cloning a node beats re-parsing markup for every row of a
// tree that is rebuilt on every state change.
const cache = new Map();

function proto(name) {
  let node = cache.get(name);
  if (!node) {
    const holder = document.createElement('div');
    holder.innerHTML = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16">'
      + (PATHS[name] || '') + '</svg>';
    node = holder.firstElementChild;
    cache.set(name, node);
  }
  return node;
}

/** One icon, ready to append. `cls` picks the size: `i`, or `i big`. */
export function icon(name, cls = 'i') {
  const node = proto(name).cloneNode(true);
  node.setAttribute('class', cls);
  return node;
}
