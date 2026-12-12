import { useState } from 'react';
import Modal from './Modal.jsx';

// Asked before a product image or brand logo is uploaded: where it comes from
// and under which licence, stored with the image (source_url / license /
// attribution) and in the audit log. Uploading requires the user to confirm
// that BSC may use the image.
const SOURCES = [
  ['own', 'Our own photograph / artwork', 'BSC owned'],
  ['brand', 'Supplied by the brand owner or supplier with permission', 'Used with permission of the rights holder'],
  ['licensed', 'Licensed stock image', ''],
  ['other', 'Other (describe the licence)', ''],
];

export default function ImageRightsDialog({ title, files, onCancel, onConfirm, busy }) {
  const [source, setSource] = useState('own');
  const [license, setLicense] = useState(SOURCES[0][2]);
  const [sourceUrl, setSourceUrl] = useState('');
  const [attribution, setAttribution] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const needsLicence = !license.trim();
  const needsUrl = ['licensed', 'other'].includes(source) && !sourceUrl.trim();
  return (
    <Modal title={title} onClose={onCancel} busy={busy}>
      <p className="muted" style={{ marginTop: 0 }}>
        {files.length} file{files.length === 1 ? '' : 's'}: {files.map((f) => f.name).join(', ')}
      </p>
      <p className="note">Do not upload images copied from search results, other brands' websites or marketplaces unless BSC holds a licence. A search engine is not proof of a licence.</p>
      <label className="field"><span className="field-label">Where does this image come from?</span>
        <select value={source} onChange={(e) => { const s = SOURCES.find((x) => x[0] === e.target.value); setSource(s[0]); setLicense(s[2]); }}>
          {SOURCES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </select></label>
      <label className="field"><span className="field-label">Licence / permission (required)</span>
        <input maxLength={120} value={license} onChange={(e) => setLicense(e.target.value)} placeholder="e.g. Shutterstock standard licence #12345" /></label>
      <label className="field"><span className="field-label">Source URL or reference{['licensed', 'other'].includes(source) ? ' (required)' : ''}</span>
        <input maxLength={500} value={sourceUrl} onChange={(e) => setSourceUrl(e.target.value)} placeholder="Licence page, email reference or agreement number" /></label>
      <label className="field"><span className="field-label">Attribution / credit</span>
        <input maxLength={255} value={attribution} onChange={(e) => setAttribution(e.target.value)} placeholder="Photographer or rights holder" /></label>
      <label className="row" style={{ marginBottom: 14 }}>
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
        I confirm BSC has the right to use {files.length === 1 ? 'this image' : 'these images'} and that no watermark or licence notice was removed.
      </label>
      <div className="row">
        <button className="btn primary" disabled={busy || !confirmed || needsLicence || needsUrl}
          onClick={() => onConfirm({ license: license.trim(), sourceUrl: sourceUrl.trim(), attribution: attribution.trim() })}>
          {busy ? 'Uploading…' : 'Upload'}
        </button>
        <button className="btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </Modal>
  );
}
