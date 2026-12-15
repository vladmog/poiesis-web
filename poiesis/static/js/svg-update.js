// Browsers can deliver a whole wheel or pinch gesture to its initial SVG
// target. Keep matching nodes connected when their drawing or size changes.
function slot(node) {
  if (node.nodeType !== Node.ELEMENT_NODE) return node.nodeName;
  // These layers update through references held by their owners.
  if (node.hasAttribute('data-managed-layer')) return node;
  const {area, artwork, areaMove, resizeId, resizeCorner, effectCell} = node.dataset;
  const owner = area ?? artwork ?? areaMove ?? resizeId ?? '';
  const part = resizeCorner ?? (node.hasAttribute('data-grid-surface') ? 'surface' : effectCell) ?? '';
  return [node.localName, node.classList[0] || '', node.id, owner, part].join('|');
}

function updateNode(node, next) {
  if (node.isEqualNode(next)) return;
  if (node.nodeType !== Node.ELEMENT_NODE) {
    node.nodeValue = next.nodeValue;
    return;
  }
  for (const name of node.getAttributeNames()) {
    if (!next.hasAttribute(name)) node.removeAttribute(name);
  }
  for (const {name, value} of next.attributes) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }
  updateSvgChildren(node, next);
}

/** Update declarative SVG children in place, leaving siblings from end onward alone. */
export function updateSvgChildren(parent, next, end = null) {
  let cursor = parent.firstChild;
  for (const fresh of Array.from(next.childNodes)) {
    if (cursor !== end && slot(cursor) === slot(fresh)) {
      updateNode(cursor, fresh);
      cursor = cursor.nextSibling;
      continue;
    }
    // Insertions leave existing targets attached. On removal, discard only
    // obsolete siblings before the match, so that the match itself never moves.
    let match = cursor;
    const key = slot(fresh);
    while (match !== end && slot(match) !== key) match = match.nextSibling;
    if (match === end) {
      parent.insertBefore(fresh, cursor);
    } else {
      while (cursor !== match) {
        const obsolete = cursor;
        cursor = cursor.nextSibling;
        obsolete.remove();
      }
      updateNode(match, fresh);
      cursor = match.nextSibling;
    }
  }
  while (cursor !== end) {
    const obsolete = cursor;
    cursor = cursor.nextSibling;
    obsolete.remove();
  }
}
