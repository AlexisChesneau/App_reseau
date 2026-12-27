// Panneau d'un lab : consigne, plan d'adressage, indices, vérification, correction.

import { useState } from 'react';
import { labById, runChecks, type CheckResult } from '../labs';
import { Icon } from './icons';
import { Confirm, Sheet } from './Sheet';
import { store } from './store';

type Tab = 'consigne' | 'adressage' | 'indices' | 'verif' | 'correction';

export function LabSheet({ onClose }: { onClose: () => void }) {
  const progress = store.ws.lab;
  const lab = progress ? labById(progress.id) : undefined;
  const [tab, setTab] = useState<Tab>('consigne');
  const [results, setResults] = useState<{ label: string; result: CheckResult }[] | null>(null);
  const [showFix, setShowFix] = useState(false);
  const [askFix, setAskFix] = useState(false);
  const [askRestart, setAskRestart] = useState(false);
  if (!lab || !progress) return null;

  const tabs: [Tab, string][] = [['consigne', 'Consigne'], ['adressage', 'Adressage'], ['indices', 'Indices'], ['verif', 'Vérifier'], ['correction', 'Correction']];
  const passed = results?.filter((r) => r.result.ok).length ?? 0;

  return (
    <Sheet title={`Lab ${lab.title}`} onClose={onClose}>
      <div className="tabs">
        {tabs.map(([k, t]) => <button key={k} className={`tab${tab === k ? ' on' : ''}`} onClick={() => setTab(k)}>{t}</button>)}
      </div>

      {tab === 'consigne' && (
        <>
          <p>{lab.summary}</p>
          <ol>{lab.consigne.map((c, i) => <li key={i}>{c}</li>)}</ol>
          <button className="btn small" style={{ marginTop: 12 }} onClick={() => setAskRestart(true)}>Recommencer le lab</button>
        </>
      )}

      {tab === 'adressage' && (
        <table className="addr">
          <thead><tr><th>Équipement</th><th>Interface</th><th>Adresse / masque / passerelle</th></tr></thead>
          <tbody>
            {lab.adressage.map((r, i) => (
              <tr key={i}>
                <td><b>{r.device}</b></td>
                <td>{r.iface}{r.vlan && <><br /><small className="vlan">VLAN {r.vlan}</small></>}</td>
                <td className="mono">
                  {r.ip}<br />{r.mask}
                  {r.gateway && r.gateway !== '—' && <><br /><small className="gw">passerelle {r.gateway}</small></>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {tab === 'indices' && (
        <>
          {lab.indices.slice(0, progress.hints).map((h, i) => <div key={i} className="msg warn hint"><Icon name="bulb" size={18} /> <span>{h}</span></div>)}
          {progress.hints < lab.indices.length
            ? <button className="btn block" onClick={() => store.revealHint()}>Voir l'indice {progress.hints + 1} / {lab.indices.length}</button>
            : <p style={{ color: 'var(--muted)' }}>Tous les indices sont affichés.</p>}
        </>
      )}

      {tab === 'verif' && (
        <>
          <p style={{ fontSize: 14 }}>La vérification teste ce qui fonctionne réellement (pings simulés, état des interfaces) : toute configuration correcte est acceptée.</p>
          <button className="btn primary block" onClick={() => setResults(runChecks(lab.checks(progress.state), store.net))}>Vérifier mon réseau</button>
          {results && (
            <>
              <div className={`msg ${passed === results.length ? 'ok' : 'warn'}`}>
                {passed === results.length ? 'Bravo, tout fonctionne !' : `${passed} / ${results.length} points validés.`}
              </div>
              {results.map((r, i) => (
                <div key={i} className="check">
                  <span className="mark">{r.result.ok ? <Icon name="check" color="var(--green)" /> : <Icon name="cross" color="var(--red)" />}</span>
                  <div>
                    <div>{r.label}</div>
                    {!r.result.ok && r.result.detail && <div className="d">{r.result.detail}</div>}
                  </div>
                </div>
              ))}
            </>
          )}
        </>
      )}

      {tab === 'correction' && (
        showFix ? (
          <>
            {lab.correction(progress.state).map((c, i) => (
              <div key={i}>
                <h3>{c.title}</h3>
                <pre className="code">{c.lines.join('\n')}</pre>
              </div>
            ))}
            <p style={{ fontSize: 13, color: 'var(--muted)' }}>Ceci est une solution possible : d'autres choix (ports, ordre des commandes) sont aussi acceptés.</p>
          </>
        ) : (
          <button className="btn block" onClick={() => setAskFix(true)}>Afficher la correction</button>
        )
      )}

      {askFix && <Confirm title="Voir la correction ?" text="Essayez d'abord avec les indices : c'est en cherchant qu'on apprend." ok="Afficher" onOk={() => setShowFix(true)} onClose={() => setAskFix(false)} />}
      {askRestart && (
        <Confirm title="Recommencer ?" text="Votre travail sur ce lab sera remplacé par l'état de départ." ok="Recommencer" danger
          onOk={() => { store.startLab(lab.id); setResults(null); setShowFix(false); }} onClose={() => setAskRestart(false)} />
      )}
    </Sheet>
  );
}
