import React, { useEffect, useMemo, useRef, useState } from 'react';
import './App.css';
import { qrPath } from '../../public/qr.mjs';
import { boxLink, MAX_NAME } from './boxes.mjs';
import { loadHomeBoxes } from './load.mjs';

// Printed labels live for years, so the code always opens the public site, also when printed from a test server.
const BASE = location.protocol === 'https:' ? location.origin : 'https://where-d-we-put-it-production.up.railway.app';
const NUMBER = document.querySelector('meta[name="linq-number"]')?.content ?? '';
const PX_PER_MM = 96 / 25.4;

// number: for one, two and three digits, the biggest size and the width there is for it (beside or above the QR code), in mm.
const LABELS = {
  Large: { width: 190, height: 125, perPage: 2, columns: 1, qr: 40, number: [[120, 122], [104, 122], [80, 122]], nameWidth: 172, listLines: 10, nameSizes: [26, 22, 18, 15, 12], place: 8, list: 5.5 },
  Medium: { width: 93, height: 84, perPage: 6, columns: 2, qr: 28, number: [[62, 37], [43, 74], [42, 74]], nameWidth: 75, listLines: 6, nameSizes: [15, 13, 11, 9, 7.5], place: 5.5, list: 4 },
  Small: { width: 93, height: 42, perPage: 12, columns: 2, qr: 24, number: [[34, 45], [34, 45], [30, 45]], nameWidth: 46, /* beside the code, not above it */ listLines: 0, nameSizes: [9, 8, 7, 6, 5], place: 4, list: 0 },
};

const sampleBoxes = [
  { name: 'Christmas box', place: 'garage', contents: ['tree lights', 'tree stand', '4 stockings', 'star'], printList: true, included: true },
  { name: 'Winter clothes', place: 'attic', contents: ['jackets', 'gloves', 'wool hats'], printList: true, included: true },
  { name: 'Documents', place: 'office closet', contents: ['passports', 'insurance', 'warranty cards'], printList: false, included: true },
  { name: 'Tools', place: 'basement shelf', contents: ['drill', 'two batteries', 'screws', 'tape measure', 'hammer', 'level', 'pliers', 'sandpaper'], printList: true, included: true },
];

const loadBoxes = () => loadHomeBoxes(sampleBoxes.map((box) => ({ ...box, contents: [...box.contents] })));

/** One line above the boxes: whose boxes these are. */
function BoxesNote({ from, count }) {
  if (from === 'demo') return <p className="note">These are the boxes of the sample home.</p>;
  if (from === 'home') return count ? <p className="note">These are the boxes of your home. Changes here are only for printing.</p> : <p className="note">Your home has no boxes yet. Text a photo of an open box, or add one here.</p>;
  if (from === 'offline') return <p className="note">We could not load your boxes just now, so these are examples. Reload the page to try again.</p>;
  return <p className="note">These are examples. To see your own boxes, text <b>dashboard</b> to your home's number, open the link, and come back here.</p>;
}

/** A number field that can be emptied while typing; the value counts as soon as it is a number in range. */
function NumberField({ id, value, max, onChange }) {
  const [draft, setDraft] = useState(null);
  const change = (text) => { setDraft(text); const n = Math.floor(Number(text)); if (text !== '' && n >= 1) onChange(Math.min(max, n)); };
  return <input id={id} type="number" inputMode="numeric" min="1" max={max} value={draft ?? value} onChange={(event) => change(event.target.value)} onBlur={() => setDraft(null)} />;
}

function fitName(name, widthMm, sizesMm) {
  const text = String(name || 'Untitled box').trim() || 'Untitled box';
  const canvas = document.createElement('canvas');
  const context = canvas.getContext('2d');
  const pxWidth = widthMm * PX_PER_MM;
  const measure = (value, size) => {
    if (!context) return value.length * size * 0.55;
    context.font = `800 ${size * PX_PER_MM}px system-ui`;
    return context.measureText(value).width;
  };
  for (const size of sizesMm) {
    const wordsFit = text.split(/\s+/).every((word) => measure(word, size) <= pxWidth);
    const linesNeeded = Math.ceil(measure(text, size) / pxWidth);
    if (wordsFit && linesNeeded <= 2) return { size, breakWord: false, lines: linesNeeded };
  }
  const smallest = sizesMm[sizesMm.length - 1];
  return { size: smallest, breakWord: true, lines: 2 };
}

/** The size in mm at which a number fills its space without touching the QR code. */
function fitNumber(text, [most, widthMm]) {
  const context = document.createElement('canvas').getContext('2d');
  if (!context) return most * 0.8;
  context.font = '800 100px system-ui';
  return Math.min(most, (widthMm * 100) / context.measureText(text).width);
}

function QrCode({ value, size }) {
  const { d, size: qrSize } = qrPath(value);
  return <svg className="qr-code" viewBox={`0 0 ${qrSize} ${qrSize}`} width={`${size}mm`} height={`${size}mm`} shapeRendering="crispEdges" aria-label="QR code"><path d={d} fill="#000" /></svg>;
}

function LabelFrame({ children, className = '', width, height }) {
  return <article className={`label ${className}`} style={{ '--label-width': `${width}mm`, '--label-height': `${height}mm` }}><div className="label-band" aria-hidden="true"><span className="punched-hole" /></div>{children}</article>;
}

function NumberLabel({ number, sizeName }) {
  const spec = LABELS[sizeName];
  const name = `Box ${number}`;
  const value = boxLink(BASE, name);
  const size = fitNumber(String(number), spec.number[Math.min(3, String(number).length) - 1]);
  return <LabelFrame className={`number-label label-${sizeName.toLowerCase()}`} width={spec.width} height={spec.height}>
    <div className="number-copy"><span className="label-word">BOX</span><strong className="label-number" style={{ fontSize: `${size}mm` }}>{number}</strong></div>
    <div className="label-qr-wrap"><QrCode value={value} size={spec.qr} /><span className="scan-caption">Scan to ask what's inside</span></div>
  </LabelFrame>;
}

function visibleContents(contents, limit) {
  if (contents.length <= limit) return { items: contents, more: 0 };
  const visible = Math.max(0, limit - 1);
  return { items: contents.slice(0, visible), more: contents.length - visible };
}

function BoxLabel({ box, sizeName }) {
  const spec = LABELS[sizeName];
  const value = boxLink(BASE, box.name || 'this box');
  const nameFit = fitName(box.name, spec.nameWidth, spec.nameSizes);
  const list = visibleContents(box.contents.filter((item) => item.trim()), spec.listLines - (sizeName === 'Large' && nameFit.lines > 1 ? 4 : 0));
  const showList = box.printList && sizeName !== 'Small' && list.items.length > 0;
  return <LabelFrame className={`box-label label-${sizeName.toLowerCase()}`} width={spec.width} height={spec.height}>
    <div className="box-name-area" style={{ '--name-size': `${nameFit.size}mm` }}><strong dir="auto" className={`box-name${nameFit.breakWord ? ' can-break-word' : ''}`}>{box.name || 'Untitled box'}</strong>{box.place && <span className="box-place" dir="auto">{box.place}</span>}</div>
    <div className="box-bottom-row">
      {showList && <div className="contents-list"><span className="inside-heading">Inside</span><ul>{list.items.map((item, index) => <li key={`${item}-${index}`} dir="auto">{item}</li>)}{list.more > 0 && <li>+ {list.more} more</li>}</ul></div>}
      <div className="label-qr-wrap"><QrCode value={value} size={spec.qr} /><span className="scan-caption">Scan to ask what's inside</span></div>
    </div>
  </LabelFrame>;
}

function PreviewPages({ labels, sizeName, paper, kind }) {
  const spec = LABELS[sizeName];
  const pages = [];
  for (let start = 0; start < labels.length; start += spec.perPage) {
    const pageLabels = labels.slice(start, start + spec.perPage);
    pages.push(<div className={`paper paper-${paper === 'US Letter' ? 'letter' : 'a4'}`} key={start}><div className={`paper-label-grid grid-${sizeName.toLowerCase()}`}>{pageLabels.map((item, index) => kind === 'numbered' ? <NumberLabel key={index} number={item} sizeName={sizeName} /> : <BoxLabel key={`${item.name}-${index}`} box={item} sizeName={sizeName} />)}</div></div>);
  }
  return <div className="preview-pages">{pages}</div>;
}

function ScaledPreview({ labels, sizeName, paper, kind }) {
  const viewportRef = useRef(null);
  const [columnWidth, setColumnWidth] = useState(0);
  const spec = LABELS[sizeName];
  const paperWidth = paper === 'US Letter' ? 215.9 : 210;
  const paperHeight = paper === 'US Letter' ? 279.4 : 297;
  const pageCount = Math.max(1, Math.ceil(labels.length / spec.perPage));
  const scale = columnWidth ? Math.min(1, Math.max(0.1, (columnWidth - 8) / (paperWidth * PX_PER_MM))) : 1;
  const stageHeight = pageCount * paperHeight * PX_PER_MM * scale + Math.max(0, pageCount - 1) * 18 * scale;
  useEffect(() => {
    const node = viewportRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => setColumnWidth(entries[0].contentRect.width));
    observer.observe(node);
    setColumnWidth(node.getBoundingClientRect().width);
    return () => observer.disconnect();
  }, []);
  return <div className="preview-viewport" ref={viewportRef} style={{ height: `${stageHeight + 8}px` }}><div className="preview-scale" style={{ transform: `scale(${scale})` }}><PreviewPages labels={labels} sizeName={sizeName} paper={paper} kind={kind} /></div></div>;
}

function PrintControls({ paper, setPaper, sizeName, setSizeName, disabled }) {
  return <div className="box-print-controls"><label htmlFor="box-paper">Paper</label><select id="box-paper" value={paper} onChange={(event) => setPaper(event.target.value)}><option>A4</option><option>US Letter</option></select><label htmlFor="box-size">Label size</label><select id="box-size" value={sizeName} onChange={(event) => setSizeName(event.target.value)}><option>Large</option><option>Medium</option><option>Small</option></select><button className="print-button" type="button" disabled={disabled} onClick={() => window.print()}>Print labels <span aria-hidden="true">↗</span></button></div>;
}

function NumberedControls({ count, setCount, firstNumber, setFirstNumber, paper, setPaper, sizeName, setSizeName }) {
  return <div className="controls card"><div className="section-heading"><p className="eyebrow">Numbered labels</p><h2>Make your set</h2></div><div className="form-fields"><label htmlFor="count">How many labels</label><NumberField id="count" max={60} value={count} onChange={setCount} /><label htmlFor="first-number">First number</label><NumberField id="first-number" max={999} value={firstNumber} onChange={setFirstNumber} /><label htmlFor="paper">Paper</label><select id="paper" value={paper} onChange={(event) => setPaper(event.target.value)}><option>A4</option><option>US Letter</option></select><label htmlFor="label-size">Label size</label><select id="label-size" value={sizeName} onChange={(event) => setSizeName(event.target.value)}><option>Large</option><option>Medium</option><option>Small</option></select></div><button className="print-button" type="button" onClick={() => window.print()}>Print labels <span aria-hidden="true">↗</span></button><p className="hint">{count} {count === 1 ? 'label' : 'labels'} · {sizeName} · {paper}</p></div>;
}

function BoxEditor({ box, index, onChange }) {
  const update = (key, value) => onChange(index, { ...box, [key]: value });
  return <article className="box-editor card" dir="auto"><label className="include-box"><input type="checkbox" checked={box.included} onChange={(event) => update('included', event.target.checked)} /><span>Include this box</span></label><div className="box-inputs"><label>Name<input dir="auto" maxLength={MAX_NAME} value={box.name} onChange={(event) => update('name', event.target.value)} /></label><label>Place<input dir="auto" maxLength={MAX_NAME} value={box.place} onChange={(event) => update('place', event.target.value)} /></label></div><label className="contents-input">Contents<textarea dir="auto" value={box.contents.join('\n')} onChange={(event) => update('contents', event.target.value.split('\n'))} rows="4" /></label><label className="switch-row"><input type="checkbox" checked={box.printList} onChange={(event) => update('printList', event.target.checked)} /><span className="switch" aria-hidden="true" /><span>Print the list</span></label></article>;
}

function App() {
  const [activeTab, setActiveTab] = useState(location.hash === '#my-boxes' ? 'my-boxes' : 'numbered');
  const [count, setCount] = useState(6);
  const [firstNumber, setFirstNumber] = useState(1);
  const [paper, setPaper] = useState('A4');
  const [sizeName, setSizeName] = useState('Medium');
  const [boxes, setBoxes] = useState([]);
  const [boxesFrom, setBoxesFrom] = useState(null); // null until asked: home, demo, examples or offline
  const [boxesLoading, setBoxesLoading] = useState(false);
  useEffect(() => { if (activeTab !== 'my-boxes' || boxesFrom || boxesLoading) return; setBoxesLoading(true); loadBoxes().then((loaded) => { setBoxes(loaded.boxes); setBoxesFrom(loaded.from); }).finally(() => setBoxesLoading(false)); }, [activeTab, boxesFrom, boxesLoading]);
  const numberedLabels = useMemo(() => Array.from({ length: count }, (_, index) => firstNumber + index), [count, firstNumber]);
  const includedBoxes = boxes.filter((box) => box.included);
  const updateBox = (index, next) => setBoxes((current) => current.map((box, boxIndex) => boxIndex === index ? next : box));
  const addBox = () => setBoxes((current) => [...current, { name: 'New box', place: '', contents: [], printList: true, included: true }]);
  return <main className="app-shell"><style>{`@page { size: ${paper === 'US Letter' ? 'letter' : 'A4'}; margin: 0; }`}</style><p className="home-link"><a href="/">Where'd We Put It?</a></p><header className="site-header"><div><h1>Box labels</h1><ol className="steps"><li><span>1</span><p>Stick a label on each box.</p></li><li><span>2</span><p>Take one photo of the open box with the label in the picture.</p></li><li><span>3</span><p>{NUMBER.startsWith('+') ? <>Text it to <a href={`sms:${NUMBER}`} dir="ltr">{NUMBER}</a>.</> : 'Text it to us.'}</p></li></ol></div><nav className="tabs" aria-label="Box label sections"><button className={activeTab === 'numbered' ? 'tab is-active' : 'tab'} onClick={() => setActiveTab('numbered')} type="button">Numbered labels</button><button className={activeTab === 'my-boxes' ? 'tab is-active' : 'tab'} onClick={() => setActiveTab('my-boxes')} type="button">My boxes</button></nav></header>{activeTab === 'numbered' ? <section className="workspace" aria-label="Numbered label maker"><NumberedControls {...{ count, setCount, firstNumber, setFirstNumber, paper, setPaper, sizeName, setSizeName }} /><section className="preview-panel card" aria-labelledby="preview-title"><div className="preview-heading"><div><p className="eyebrow">Live preview</p><h2 id="preview-title">Your pages</h2></div><span className="page-count">{Math.ceil(count / LABELS[sizeName].perPage)} {Math.ceil(count / LABELS[sizeName].perPage) === 1 ? 'page' : 'pages'}</span></div><ScaledPreview labels={numberedLabels} sizeName={sizeName} paper={paper} kind="numbered" /></section></section> : <section className="workspace boxes-workspace" aria-label="My boxes label maker"><div className="controls boxes-controls card"><div className="section-heading"><p className="eyebrow">My boxes</p><h2>Choose what to print</h2></div><PrintControls paper={paper} setPaper={setPaper} sizeName={sizeName} setSizeName={setSizeName} disabled={!includedBoxes.length} />{boxesFrom && <BoxesNote from={boxesFrom} count={boxes.length} />}{!boxesFrom ? <p className="status" role="status">Loading boxes...</p> : <div className="box-list">{boxes.map((box, index) => <BoxEditor key={index} box={box} index={index} onChange={updateBox} />)}</div>}<button className="add-button" type="button" onClick={addBox}>Add a box</button></div><section className="preview-panel card" aria-labelledby="boxes-preview-title"><div className="preview-heading"><div><p className="eyebrow">Live preview</p><h2 id="boxes-preview-title">Your boxes</h2></div><span className="page-count">{Math.max(1, Math.ceil(includedBoxes.length / LABELS[sizeName].perPage))} {Math.ceil(includedBoxes.length / LABELS[sizeName].perPage) === 1 ? 'page' : 'pages'}</span></div>{includedBoxes.length ? <ScaledPreview labels={includedBoxes} sizeName={sizeName} paper={paper} kind="boxes" /> : <p className="empty-preview">Pick at least one box.</p>}</section></section>}</main>;
}

export default App;
