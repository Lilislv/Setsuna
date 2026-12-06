// Settings → Updates: channel picker (desktop card and mobile-layout row).
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { UpdateChannelSettings } from '../src/components/UpdateChannelSettings';
import type { UpdateChannel } from '../src/utils/updateChannel';
import '../src/App.css';

(window as any).__TAURI_INTERNALS__ = { invoke: async () => null, transformCallback: () => 0 };

function Harness() {
    const [channel, setChannel] = useState<UpdateChannel>('stable');
    const [isEn, setIsEn] = useState(false);
    return (
        <div style={{ maxWidth: 560, display: 'grid', gap: 20 }}>
            <button onClick={() => setIsEn((v) => !v)}>{isEn ? 'RU' : 'EN'}</button>
            <div className="modern-card" style={{ background: 'var(--bg-panel)', border: '1px solid var(--border-main)' }}>
                <UpdateChannelSettings channel={channel} isEn={isEn} onChange={setChannel} />
            </div>
            <div className="mobile-settings-section">
                <UpdateChannelSettings channel={channel} isEn={isEn} onChange={setChannel} variant="mobile" />
            </div>
            <div id="state">channel={channel}</div>
        </div>
    );
}

createRoot(document.getElementById('root')!).render(<Harness />);
