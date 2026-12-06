// Desktop touch mode: the tapped line shows its copy/edit/delete buttons.
import { createRoot } from 'react-dom/client';
import TextContainer from '../src/components/TextContainer';
import { setTouchModeSetting } from '../src/utils/touchMode';
import '../src/components/TouchModeLayer.css';

(window as any).__TAURI_INTERNALS__ = { invoke: async () => null, transformCallback: () => 0 };
setTouchModeSetting('on');
const lines = ['自他ともに認める天才少女、五島絵梨奈15歳。', '再び現場に参上！', '私は1人、公園に舞い戻った。'];
createRoot(document.getElementById('root')!).render(
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
        <TextContainer contentKey="t" lines={lines} onDelete={() => {}} onEdit={() => {}} furiganaMode="off" language="ru" />
    </div>,
);
