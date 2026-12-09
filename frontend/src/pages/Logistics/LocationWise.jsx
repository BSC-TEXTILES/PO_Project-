import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import api from '../../api.js';
import { useLiveRefresh } from '../../hooks/useLiveRefresh.js';
import { useLogistics, LOCATION_META, fmtMoney, fmtNum, errMsg } from './logistics.js';

const ROWS = [
  ['totalShipments', 'Shipments', 'all'], ['pendingDispatch', 'Pending dispatch', 'pending-dispatch'], ['inTransit', 'In transit', 'in-transit'],
  ['outForDelivery', 'Out for delivery', 'out-for-delivery'], ['delivered', 'Delivered', 'delivered'], ['delayed', 'Delayed', 'delayed'],
  ['pendingReceipt', 'Pending goods receipt', 'all?group=delivered&title=Pending Goods Receipt'], ['fullyReceived', 'Fully received', 'all?group=fully_received&title=Fully Received'],
];

// One panel per location the user may manage; each figure opens that location's list.
export default function LocationWise() {
  const { locations, setLocation } = useLogistics();
  const navigate = useNavigate();
  const [data, setData] = useState({});
  const [error, setError] = useState('');

  const load = useCallback(() => {
    Promise.all(locations.map((l) => api.get('/logistics/dashboard', { params: { location: l.code } }).then((r) => [l.code, r.data])))
      .then((pairs) => { setData(Object.fromEntries(pairs)); setError(''); })
      .catch((e) => setError(errMsg(e)));
  }, [locations]);
  useEffect(() => { load(); }, [load]);
  useLiveRefresh(['lr_tracking', 'receipts'], load);

  const open = async (code, to) => {
    await setLocation(code);
    navigate(`/lr-tracking/${to}`);
  };

  return (
    <div>
      <div className="lg-section-head">
        <div><h2>Location-wise Tracking</h2><span className="muted">Separate registers for each store — click any figure to open that location's records</span></div>
      </div>
      {error && <div className="lg-error">{error}</div>}
      <div className="lg-loc-grid">
        {locations.map((l) => {
          const c = data[l.code]?.cards;
          return (
            <div key={l.code} className="card lg-loc-card" style={{ '--tone': LOCATION_META[l.code]?.tone }}>
              <div className="lg-loc-card-head">
                <span className="lg-select-code">{l.code}</span>
                <div><strong>{l.city || l.name}</strong><div className="muted lg-small">{l.address}</div></div>
              </div>
              {!c ? <div className="lg-skeleton" style={{ height: 180 }} /> : (
                <>
                  <ul className="lg-loc-stats">
                    {ROWS.map(([k, label, to]) => (
                      <li key={k}><button type="button" onClick={() => open(l.code, to)}><span>{label}</span><strong>{fmtNum(c[k])}</strong></button></li>
                    ))}
                  </ul>
                  <div className="lg-loc-foot">
                    <span>PO value {fmtMoney(c.totalPoValue)}</span>
                    <span>{fmtNum(c.goodsInTransitQty)} pcs on the road</span>
                  </div>
                  <button type="button" className="btn sm primary" onClick={() => open(l.code, '')}>Open {l.code} dashboard</button>
                </>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
