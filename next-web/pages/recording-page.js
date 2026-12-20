import { mountRecordingList } from '../components/recording-list.js';
import { createHomeProgramContextMenu } from '../components/home-program-context-menu.js';
import { openProgramDetailDialog } from '../components/program-detail-dialog.js';
import { retryRecordingData } from '../services/recording-store.js';

export function renderRecordingPage(container) {
  const page = document.createElement('div');
  page.className = 'recording-page';
  page.innerHTML = '<section class="panel recording-page-panel" aria-label="録画中番組一覧"><div class="recording-page-content"></div></section>';
  container.replaceChildren(page);
  const menu = createHomeProgramContextMenu({
    onAction(action, item) {
      if (action === 'rule') return openProgramDetailDialog({ id: item.id, initialAction: 'rule', onChanged: retryRecordingData });
    }
  });
  const dispose = mountRecordingList(page.querySelector('.recording-page-content'), {
    showStorageWarnings: true,
    bindMenu: (content, itemOf) => menu.bind(content, event => {
      const item = itemOf(event);
      return item && { kind: 'recording', id: item.model.id, title: item.model.title, model: item.model,
        program: item.program, refresh: retryRecordingData };
    })
  });
  return () => { menu.destroy(); dispose(); };
}
