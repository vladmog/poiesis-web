// Projects: what you are working on, and the others you can come back to.
//
// Every edit is written straight to the project file, so there is no unsaved
// state to lose. Save exists for the reassurance, and because Duplicate should
// copy what is on screen.

import { $, api, confirmBox, guard, promptBox, text, toast } from './api.js';
import { applyProjectState, setState, state } from './store.js';
import * as sheets from './sheets.js';

let onChanged = null;
let renderedList = null;

const apply = (data, {reset=false, renamedFrom, fresh=false}={}) => {
  if (!applyProjectState(data,{reset,renamedFrom})) return;
  onChanged?.({reset,fresh});
  sheets.close({focusTarget:reset ? $('stage-col') : null});
};

async function refreshList() {
  const data = await guard(() => api('/api/projects'));
  if (data) setState({ projects: data.projects });
}

export function render() {
  if (!state.project) return;
  $('project-name').textContent = state.project.name;
  const sel = $('project-open');
  const active = state.project;
  if (renderedList !== state.projects || sel.options[0]?.value !== active.slug ||
      sel.options[0]?.text !== active.name) {
    const rows = [active, ...state.projects.filter(row => row.slug !== active.slug)];
    sel.replaceChildren(...rows.map(row => new Option(row.name, row.slug)));
    renderedList = state.projects;
  }
  sel.value = active.slug;

  const notes = $('project-notes');
  notes.replaceChildren();
  if (state.project.notes && state.project.notes.length) {
    // Something in the file did not add up and was repaired on the way in.
    // Say what, once, rather than letting it look like data loss.
    notes.style.display = 'block';
    notes.append(text('div', null, 'Opening this project needed repairs:'));
    for (const n of state.project.notes) notes.append(text('div', null, '· ' + n));
  } else {
    notes.style.display = 'none';
  }
}

async function transfer(button, label, run) {
  const original = button.textContent;
  button.disabled = true;
  button.textContent = label;
  try { await guard(run); }
  finally { button.disabled = false; button.textContent = original; }
}

export async function init(opts = {}) {
  onChanged = opts.onChanged;
  const picker = $('project-zip');
  $('project-import').onclick = () => picker.click();
  picker.onchange = () => {
    const file = picker.files[0];
    picker.value = '';
    if (!file) return;
    transfer($('project-import'), 'Importing…', async () => {
      if (file.size > 256 * 1024 ** 2) throw Error('Project ZIP exceeds 256 MiB.');
      const headers = {'Content-Type':'application/zip'};
      const send = () => fetch('/api/projects/import', {method:'POST', headers, body:file});
      let response = await send();
      let data = await response.json();
      if (response.status === 409 && data.detail?.conflict) {
        const {name, slug, conflict} = data.detail;
        const choice = await confirmBox('Project already exists',
          '“' + name + '” (' + slug + ') is already saved. Overwriting replaces its drawings, files and undo history. Making a copy keeps both.',
          {ok:'Make a copy', alternative:'Overwrite'});
        if (!choice) return;
        headers['X-Poiesis-Decision'] = choice === 'alternative' ? conflict : 'copy';
        response = await send();
        data = await response.json();
      }
      if (response.status === 409 && data.detail?.trust) {
        if (!await confirmBox('Trust this project?', 'This ZIP includes custom program files. Python can run on the computer hosting Studio when the project opens. Only confirm if you trust the sender.')) return;
        headers['X-Poiesis-Trust'] = data.detail.trust;
        response = await send();
        data = await response.json();
      }
      if (data.detail?.conflict) throw Error('The project changed. Please import again.');
      if (!response.ok) throw Error(data.detail || 'Could not import this ZIP.');
      apply(data,{reset:true});
      await refreshList();
      render();
      toast('Imported ' + data.project.name + '.');
    });
  };
  $('project-export').onclick = () => transfer($('project-export'), 'Exporting…', async () => {
    const slug = state.project.slug;
    const response = await fetch('/api/project/export?slug=' + encodeURIComponent(slug));
    if (!response.ok) throw Error((await response.json()).detail || 'Could not export project.');
    const link = document.createElement('a');
    link.href = URL.createObjectURL(await response.blob());
    link.download = slug + '.poiesis.zip';
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  });
  await refreshList();

  $('btn-project-new').onclick = () => guard(async () => {
    const name = await promptBox('Name the new project', 'Untitled');
    if (name === null) return;
    apply(await api('/api/projects/new', 'POST', { name: name || 'Untitled', starter_paper:false }),{reset:true,fresh:true});
    await refreshList();
    render();
  });

  $('project-open').onchange = () => guard(async () => {
    const slug = $('project-open').value;
    if (!slug || slug === state.project.slug) return;
    try {
      apply(await api('/api/projects/open', 'POST', { slug }),{reset:true});
    } finally {
      $('project-open').value = state.project.slug;
    }
    await refreshList();
    render();
  });

  $('btn-project-duplicate').onclick = () => guard(async () => {
    const name = await promptBox('Name the copy', state.project.name + ' copy');
    if (name === null) return;
    apply(await api('/api/projects/duplicate', 'POST',
      { slug: state.project.slug, name }),{reset:true});
    await refreshList();
    render();
    toast('Duplicated — you are now in the copy.');
  });

  $('btn-project-rename').onclick = () => guard(async () => {
    const oldSlug = state.project.slug;
    const name = await promptBox('Rename this project', state.project.name);
    if (name === null || !name) return;
    apply(await api('/api/project/name', 'PUT', { name }),{renamedFrom:oldSlug});
    await refreshList();
    render();
  });

  $('btn-project-delete').onclick = async () => {
    const { name, slug } = state.project;
    if (!await confirmBox(`Delete ${name}?`,
      'The project folder and every file imported into it are removed from disk. '
      + 'This cannot be undone.')) return;
    guard(async () => {
      apply(await api('/api/projects/delete', 'POST', { slug }),{reset:true});
      await refreshList();
      render();
    });
  };

  $('btn-project-save').onclick = () => guard(async () => {
    apply(await api('/api/project/save', 'POST'));
    toast('Saved.');
  });
}
