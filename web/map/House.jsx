import React, { useRef } from 'react';
import './House.css';

// The house of the live map, cut open from the side. Only the picture and its layout live here: every room is a box
// with data-room, a label and a content area (.h-content) for the tags. See House.css for the four layouts.

const NAMES = {
  attic: 'Attic', bedroom: 'Bedroom', bathroom: 'Bathroom', office: 'Office', living: 'Living room', kitchen: 'Kitchen', hall: 'Hall',
  basement: 'Basement', garage: 'Garage', car: 'Car', garden: 'Garden', elsewhere: 'Elsewhere', door: 'Lent out',
};
const OUTSIDE = new Set(['car', 'garden', 'elsewhere', 'door']);

const INK = '#14232B', CARD = '#FFFDF8', TEAL = '#0B5754', TEAL2 = '#2B7B76', AMBER = '#F2B134', MUTED = '#4C5B62';
const CLAY = '#C9694A', CLAY2 = '#A9502F', PLUM = '#8E5B6F', SAGE = '#7F9B82', SAGE2 = '#64826A', SAGE3 = '#98B09A', BLUE = '#6F92A0', DUSK = '#A9BFC6';
const WOOD = '#B88A5C', WOOD2 = '#96693F', KRAFT = '#CDA873', KRAFT2 = '#AE8A57', STEEL = '#8C979A', RED = '#C8322B';

// One piece of art. It keeps its shape, stands on the floor and hugs its side of the room (l, r) or the middle (c),
// so a wider room gets more wall between the pieces, not stretched furniture.
const Art = ({ side = 'c', w, h = 120, children }) => (
  <svg className={`h-art h-${side}`} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio={`${{ l: 'xMin', r: 'xMax', c: 'xMid' }[side]}YMax meet`}>{children}</svg>
);
const Shadow = ({ x, w, y = 116 }) => <ellipse cx={x} cy={y} rx={w} ry="2.6" fill={INK} opacity=".16" />;
const Glow = ({ x, y, r = 20 }) => <circle className="h-glow" cx={x} cy={y} r={r} fill={AMBER} fillOpacity=".3" />;

const ART = {
  attic: (
    <>
      <Art side="l" w={120} h={80}>
        <Shadow x={56} w={54} y={77} />
        <rect x="4" y="50" width="46" height="27" rx="3" fill={TEAL2} />
        <rect x="4" y="58" width="46" height="2.5" fill={TEAL} />
        <rect x="12" y="50" width="4" height="27" fill={KRAFT} /><rect x="38" y="50" width="4" height="27" fill={KRAFT} />
        <circle cx="21" cy="33" r="3" fill={WOOD2} /><circle cx="33" cy="33" r="3" fill={WOOD2} />
        <circle cx="27" cy="37" r="6.5" fill={WOOD} /><ellipse cx="27" cy="46" rx="7.5" ry="6" fill={WOOD} />
        <circle cx="27" cy="39" r="2.4" fill="#E8D3AC" /><circle cx="25" cy="35.5" r=".9" fill={INK} /><circle cx="29" cy="35.5" r=".9" fill={INK} />
        <rect x="56" y="45" width="42" height="32" fill={KRAFT} /><rect x="56" y="45" width="42" height="5" fill={KRAFT2} />
        <rect x="65" y="57" width="17" height="10" fill={CARD} /><rect x="67.5" y="60" width="12" height="1.5" fill={KRAFT2} /><rect x="67.5" y="63" width="8" height="1.5" fill={KRAFT2} />
        <rect x="63" y="24" width="27" height="21" fill="#DDBD8C" /><rect x="74.5" y="24" width="4" height="21" fill={KRAFT} />
        <ellipse cx="110" cy="74" rx="5.5" ry="3.2" fill={STEEL} /><circle cx="114" cy="71.6" r="1.7" fill={STEEL} /><path d="M104.5 75q-5 2-7-2" stroke={STEEL} strokeWidth="1" fill="none" strokeLinecap="round" />
      </Art>
      <Art side="r" w={130} h={80}>
        <ellipse className="h-glow" cx="86" cy="60" rx="32" ry="13" fill={AMBER} fillOpacity=".3" />
        <Shadow x={62} w={56} y={77} />
        <path d="M14 47h44v30H14z" fill={KRAFT} /><path d="M14 47l-9-8h15l7 8zM58 47l9-8H54l-8 8z" fill={KRAFT2} />
        <circle cx="26" cy="46" r="5" fill={CLAY} /><circle cx="37" cy="44" r="5.5" fill={TEAL2} /><circle cx="47" cy="46.5" r="4.5" fill={CARD} />
        <rect x="72" y="54" width="42" height="23" fill="#DDBD8C" /><rect x="72" y="54" width="42" height="4.5" fill={KRAFT} /><rect x="92" y="63" width="14" height="8" fill={CARD} />
        <path d="M50 44q12 14 25 6t25 6q10 4 16 20" stroke={INK} strokeWidth="1.1" fill="none" />
        {[[56, 51], [66, 56.5], [77, 54], [88, 54], [99, 58], [108, 65], [114, 74]].map(([x, y]) => <circle key={x} className="h-lamp" cx={x} cy={y} r="2.7" />)}
      </Art>
    </>
  ),
  bedroom: (
    <>
      <Art side="l" w={128}>
        <rect x="46" y="33" width="30" height="23" rx="1.5" fill={CARD} /><rect x="49" y="36" width="24" height="17" fill={DUSK} />
        <path d="M49 53l8-9 6 6 4-4 6 7z" fill={SAGE} /><circle cx="65" cy="41" r="2.4" fill={CARD} />
        <Shadow x={64} w={60} />
        <rect x="5" y="58" width="9" height="58" rx="3.5" fill={WOOD2} /><rect x="115" y="82" width="8" height="34" rx="3.5" fill={WOOD2} />
        <rect x="10" y="98" width="110" height="10" rx="2" fill={WOOD} />
        <rect x="14" y="108" width="5" height="8" fill={WOOD2} /><rect x="110" y="108" width="5" height="8" fill={WOOD2} />
        <rect x="12" y="88" width="106" height="12" rx="4" fill={CARD} />
        <rect x="16" y="77" width="29" height="14" rx="6.5" fill={CARD} /><path d="M18 88q13 4 26 0" stroke="#E4DCCB" strokeWidth="1.6" fill="none" />
        <path d="M40 102V92q0-12 12-12h56q10 0 10 10v12z" fill={BLUE} /><path d="M40 102V92q0-12 12-12h9q-10 2-10 14v8z" fill="#8FB0BC" />
        <rect x="92" y="80" width="26" height="22" rx="5" fill={PLUM} /><rect x="97" y="80" width="3" height="22" fill="#A3728A" /><rect x="108" y="80" width="3" height="22" fill="#A3728A" />
      </Art>
      <Art side="r" w={72}>
        <Glow x={16} y={78} />
        <Shadow x={38} w={32} />
        <rect x="5" y="94" width="22" height="22" rx="2" fill={WOOD} /><rect x="8" y="99" width="16" height="7" rx="1" fill={WOOD2} /><circle cx="16" cy="102.5" r="1.3" fill={CARD} />
        <rect x="15" y="84" width="2" height="10" fill={INK} /><path className="h-lamp" d="M8.5 86l3.5-13h8l3.5 13z" />
        <rect x="33" y="30" width="36" height="86" rx="2.5" fill={SAGE} /><rect x="36.5" y="34.5" width="13.5" height="70" rx="1.5" fill={SAGE3} /><rect x="52" y="34.5" width="13.5" height="70" rx="1.5" fill={SAGE3} />
        <circle cx="48" cy="72" r="1.3" fill={INK} /><circle cx="54" cy="72" r="1.3" fill={INK} /><rect x="33" y="109" width="36" height="7" fill={SAGE2} />
      </Art>
    </>
  ),
  bathroom: (
    <>
      <Art side="l" w={124}>
        <rect x="62" y="38" width="36" height="2.5" rx="1.2" fill={STEEL} /><rect x="69" y="39" width="21" height="24" rx="2" fill={CLAY} /><rect x="69" y="55" width="21" height="2.5" fill={CARD} opacity=".65" />
        <Shadow x={60} w={56} />
        <rect x="21" y="109" width="7" height="7" rx="2.5" fill={STEEL} /><rect x="88" y="109" width="7" height="7" rx="2.5" fill={STEEL} />
        <path d="M100 80V67q0-6-7-6h-4v4.5h3.5q2.5 0 2.5 2.5v12z" fill={STEEL} />
        <circle cx="24" cy="75" r="7" fill={CARD} /><circle cx="36" cy="71" r="9" fill={CARD} /><circle cx="50" cy="75" r="7" fill={CARD} /><circle cx="61" cy="76" r="5" fill={CARD} />
        <ellipse cx="78" cy="76" rx="6.5" ry="4.8" fill={AMBER} /><circle cx="83.5" cy="70.5" r="3.4" fill={AMBER} /><path d="M86.5 70l4 1.2-4 1.6z" fill={CLAY} /><circle cx="84" cy="69.8" r=".7" fill={INK} />
        <path d="M7 84h104v8q0 20-20 20H27Q7 112 7 92z" fill={CARD} /><path d="M9 86h100v3H9z" fill="#E2E7E3" />
        <rect x="3" y="79" width="112" height="7.5" rx="3.7" fill={CARD} />
      </Art>
      <Art side="r" w={70}>
        <Glow x={40} y={36} r={18} />
        <Shadow x={40} w={20} />
        <rect className="h-lamp" x="30" y="31" width="20" height="7" rx="3.5" />
        <circle cx="40" cy="58" r="14" fill={WOOD} /><circle cx="40" cy="58" r="11.5" fill="#DCE9EA" /><path d="M34 63l9-11" stroke={CARD} strokeWidth="2.6" strokeLinecap="round" />
        <rect x="36" y="94" width="8" height="20" fill="#E2E7E3" /><rect x="32" y="112" width="16" height="4" rx="1" fill={CARD} />
        <path d="M23 83h34v4q0 9-9 9H32q-9 0-9-9z" fill={CARD} /><path d="M38.5 83v-7h7v2.5h-4.2V83z" fill={STEEL} />
        <path d="M5 102h13l-2 14H7z" fill={CLAY} /><path d="M11.5 102q-9-9-5-19 7 7 5 19zM11.5 102q8-8 6-17-7 5-6 17z" fill={SAGE} />
      </Art>
    </>
  ),
  office: (
    <>
      <Art side="l" w={124}>
        <rect x="64" y="31" width="42" height="27" rx="2" fill={WOOD} /><rect x="66.5" y="33.5" width="37" height="22" fill="#D8B88A" />
        <rect x="70" y="37" width="9" height="9" fill={CARD} /><rect x="82" y="40" width="8" height="10" fill={DUSK} /><rect x="93" y="36" width="7" height="7" fill={CARD} />
        <path className="h-glow" d="M24 62L8 84h36z" fill={AMBER} fillOpacity=".34" />
        <Shadow x={62} w={58} />
        <rect x="8" y="88" width="5" height="28" fill={WOOD2} /><rect x="84" y="88" width="30" height="28" fill={WOOD2} />
        <rect x="87" y="92" width="24" height="9" rx="1" fill={WOOD} /><rect x="87" y="103.5" width="24" height="9" rx="1" fill={WOOD} /><circle cx="99" cy="96.5" r="1.2" fill={CARD} /><circle cx="99" cy="108" r="1.2" fill={CARD} />
        <rect x="4" y="84" width="114" height="5" rx="1.5" fill={WOOD} />
        <rect x="64" y="79" width="4" height="5" fill={INK} /><rect x="58" y="82.5" width="16" height="1.8" fill={INK} />
        <rect x="49" y="57" width="34" height="22" rx="2" fill={INK} /><rect x="51.5" y="59.5" width="29" height="17" fill="#3E5A66" /><rect x="54" y="63" width="14" height="1.6" fill={DUSK} /><rect x="54" y="67" width="20" height="1.6" fill={DUSK} />
        <rect x="14" y="81.5" width="13" height="2.6" rx="1" fill={INK} /><path d="M20 82l-5-16 9-7" stroke={INK} strokeWidth="2" fill="none" strokeLinejoin="round" /><path className="h-lamp" d="M21 54l11 6.5-5 6-10-7z" />
        <rect x="92" y="76" width="7" height="8" rx="1" fill={CLAY} /><path d="M99 78q3 0 3 2t-3 2" stroke={CLAY} strokeWidth="1.3" fill="none" />
        <rect x="27" y="71" width="26" height="22" rx="6" fill={TEAL} /><rect x="25" y="95" width="30" height="6.5" rx="3.2" fill={TEAL2} />
        <rect x="38.5" y="101" width="3" height="9" fill={INK} /><path d="M28 115q12-9 24 0" stroke={INK} strokeWidth="2.6" fill="none" strokeLinecap="round" />
      </Art>
      <Art side="r" w={70}>
        <Shadow x={42} w={26} />
        <rect x="30" y="34" width="37" height="82" rx="2" fill={WOOD2} /><rect x="33" y="37" width="31" height="76" fill="#A87A4C" />
        {[55, 74.5, 94].map((y) => <rect key={y} x="33" y={y} width="31" height="2.6" fill={WOOD2} />)}
        <rect x="35" y="40" width="5" height="15" fill={TEAL2} /><rect x="41" y="42" width="5" height="13" fill={CLAY} /><rect x="47" y="40" width="4" height="15" fill={CARD} /><rect x="52" y="43" width="6" height="12" fill={PLUM} />
        <rect x="36" y="61" width="4" height="13.5" fill={BLUE} /><rect x="41" y="59" width="6" height="15.5" fill={CARD} /><rect x="48" y="62" width="5" height="12.5" fill={SAGE} /><circle cx="58.5" cy="69.5" r="4.5" fill={DUSK} />
        <rect x="36" y="82" width="15" height="12" fill={KRAFT} /><rect x="53" y="80" width="4" height="14" fill={CLAY} /><rect x="58" y="83" width="4" height="11" fill={TEAL2} />
        <rect x="36" y="100" width="12" height="13" fill={SAGE3} /><rect x="50" y="102" width="12" height="11" fill={KRAFT} />
        <path d="M7 100h16l-2 16H9z" fill={CARD} /><path d="M15 100q-12-8-10-22 9 6 10 22zM15 100q10-10 8-26-9 8-8 26zM15 100q-2-18 0-32 5 14 0 32z" fill={SAGE2} /><path d="M15 100q-2-18 0-32" stroke={SAGE3} strokeWidth="1" fill="none" />
      </Art>
    </>
  ),
  living: (
    <>
      <Art side="l" w={128}>
        <rect x="36" y="31" width="40" height="28" rx="1.5" fill={WOOD2} /><rect x="39" y="34" width="34" height="22" fill={CARD} />
        <circle cx="63" cy="42" r="4.2" fill={CLAY} /><path d="M39 56l10-10 8 6 7-4 9 8z" fill={BLUE} />
        <ellipse cx="62" cy="116.5" rx="60" ry="3.2" fill={PLUM} opacity=".6" />
        <rect x="15" y="109" width="5" height="7" fill={WOOD2} /><rect x="104" y="109" width="5" height="7" fill={WOOD2} />
        <rect x="12" y="70" width="100" height="34" rx="9" fill={TEAL} /><rect x="16" y="92" width="92" height="17" rx="5" fill={TEAL2} />
        <rect x="5" y="84" width="15" height="27" rx="6.5" fill={TEAL} /><rect x="104" y="84" width="15" height="27" rx="6.5" fill={TEAL} />
        <rect x="24" y="78" width="19" height="17" rx="4.5" fill={CLAY} transform="rotate(-8 33 86)" /><rect x="86" y="79" width="17" height="15" rx="4" fill="#EAD9B6" transform="rotate(7 94 86)" />
        <path d="M50 93q-7 0-6 5" stroke={CARD} strokeWidth="3.2" fill="none" strokeLinecap="round" />
        <ellipse cx="62" cy="91" rx="13.5" ry="6.5" fill={CARD} /><circle cx="73.5" cy="87" r="5.2" fill={CARD} /><path d="M69.2 84.5l.8-5.5 3.5 3zM74.5 82l3.3-3 1 5.5z" fill={CARD} />
        <path d="M71 87.5q1.2 1 2.4 0M75 87.5q1.2 1 2.4 0" stroke={INK} strokeWidth=".9" fill="none" strokeLinecap="round" /><path d="M54 87q4-3 9-1" stroke="#E4DCCB" strokeWidth="1.5" fill="none" strokeLinecap="round" />
      </Art>
      <Art side="r" w={74}>
        <Glow x={15} y={46} r={24} />
        <Shadow x={40} w={32} />
        <rect x="14" y="50" width="2.2" height="64" fill={INK} /><rect x="8" y="113" width="14" height="3" rx="1.5" fill={INK} /><path className="h-lamp" d="M5.5 52l4.5-17h10l4.5 17z" />
        <rect x="30" y="28" width="41" height="88" rx="2" fill={WOOD2} /><rect x="33" y="31" width="35" height="82" fill="#A87A4C" />
        {[50, 71, 92].map((y) => <rect key={y} x="33" y={y} width="35" height="3" fill={WOOD2} />)}
        <rect x="35" y="36" width="4" height="14" fill={TEAL2} /><rect x="40" y="38" width="3.5" height="12" fill={CLAY} /><rect x="44.5" y="35" width="5" height="15" fill={CARD} /><rect x="50.5" y="39" width="3.5" height="11" fill={PLUM} /><rect x="55" y="37" width="4" height="13" fill={BLUE} transform="rotate(9 57 50)" />
        <rect x="35" y="57" width="5" height="14" fill={CLAY} /><rect x="41" y="59" width="3.5" height="12" fill={CARD} /><rect x="45.5" y="56" width="4" height="15" fill={SAGE} />
        <path d="M56.5 65h8l-1 6h-6z" fill={CARD} /><path d="M60.5 65q-5-4-3-9 4 3 3 9zM60.5 65q4-4 3-8-4 3-3 8z" fill={SAGE2} />
        <rect x="35" y="78" width="4" height="14" fill={BLUE} /><rect x="40" y="80" width="4" height="12" fill={PLUM} /><rect x="45" y="77" width="3.5" height="15" fill={TEAL2} /><rect x="52" y="88.5" width="13" height="3.5" fill={CLAY} /><rect x="53.5" y="85" width="10" height="3.5" fill={CARD} />
        <rect x="35" y="98" width="6" height="15" fill={SAGE} /><rect x="42" y="100" width="4" height="13" fill={CARD} /><rect x="47" y="97" width="5" height="16" fill={CLAY} /><rect x="55" y="101" width="11" height="12" fill={KRAFT} />
      </Art>
    </>
  ),
  kitchen: (
    <>
      <Art side="l" w={126}>
        <rect x="6" y="36" width="52" height="2.2" rx="1" fill={STEEL} />
        <path d="M15 38v6M33 38v5M49 38v12" stroke={STEEL} strokeWidth="1.5" />
        <circle cx="15" cy="52" r="8.5" fill={CLAY} /><circle cx="15" cy="52" r="5.5" fill={CLAY2} /><path d="M25.5 44h15v9q0 3.5-3.5 3.5h-8q-3.5 0-3.5-3.5z" fill={CLAY2} /><rect x="24" y="43" width="18" height="2.5" rx="1.2" fill={CLAY} /><ellipse cx="49" cy="53" rx="3.6" ry="4.5" fill={STEEL} />
        <rect x="68" y="33" width="48" height="38" rx="2" fill={CARD} /><rect x="71" y="36" width="42" height="32" fill={DUSK} />
        <circle cx="103" cy="45" r="4" fill={CARD} /><path d="M71 68v-8q10-6 21-1t21-3v12z" fill="#8FA9A8" /><rect x="91" y="36" width="2" height="32" fill={CARD} />
        <rect x="66" y="70" width="52" height="3.2" rx="1" fill={CARD} />
        <Shadow x={62} w={60} />
        <rect x="4" y="87" width="116" height="29" fill={SAGE} /><rect x="4" y="111" width="116" height="5" fill={SAGE2} />
        <rect x="7" y="91" width="23" height="18" rx="1.5" fill={SAGE3} /><rect x="32.5" y="91" width="23" height="18" rx="1.5" fill={SAGE3} /><rect x="96" y="91" width="21" height="18" rx="1.5" fill={SAGE3} />
        <circle cx="26.5" cy="94.5" r="1.2" fill={INK} /><circle cx="36" cy="94.5" r="1.2" fill={INK} /><circle cx="99.5" cy="94.5" r="1.2" fill={INK} />
        <rect x="59" y="89" width="34" height="24" rx="2" fill={INK} /><rect className="h-lamp h-lampd" x="63" y="96" width="26" height="13" rx="1.5" /><rect x="63" y="91.5" width="26" height="2" rx="1" fill="#DCD5C6" />
        <rect x="2" y="83" width="120" height="5" rx="1.5" fill={WOOD} />
        <path d="M17 83v-9q0-4.5 5-4.5h3.5v3H22q-2 0-2 2V83z" fill={STEEL} />
        <path d="M36 77h17q0 6-8.5 6T36 77z" fill={CARD} /><circle cx="41" cy="75.5" r="3" fill={CLAY} /><circle cx="46.5" cy="74.5" r="3.2" fill={AMBER} /><circle cx="50" cy="76.5" r="2.4" fill={SAGE} />
        <rect x="67" y="75" width="17" height="8" rx="1.5" fill={BLUE} /><rect x="64" y="76.5" width="23" height="2.2" rx="1.1" fill={BLUE} />
        <path d="M72 71q-3-4 0-7.5M79 71q-3-4 0-7.5" stroke={CARD} strokeWidth="1.7" fill="none" strokeLinecap="round" opacity=".85" />
        <rect x="99" y="64" width="8" height="6.5" fill={CLAY} /><circle cx="103" cy="60.5" r="4.2" fill={SAGE2} />
      </Art>
      <Art side="r" w={56}>
        <Shadow x={32} w={22} />
        <rect x="12" y="30" width="40" height="86" rx="4" fill={CARD} /><path d="M46 30h2q4 0 4 4v78q0 4-4 4h-2z" fill="#E9E3D5" />
        <rect x="12" y="59" width="40" height="2" fill="#DCD5C6" /><rect x="17" y="40" width="2.6" height="13" rx="1.3" fill={STEEL} /><rect x="17" y="67" width="2.6" height="19" rx="1.3" fill={STEEL} />
        <rect x="29" y="68" width="10" height="11" fill={AMBER} transform="rotate(-6 34 73)" /><rect x="31" y="71" width="6" height="1.3" fill={INK} opacity=".5" transform="rotate(-6 34 73)" />
        <circle cx="42" cy="41" r="2.2" fill={CLAY} /><circle cx="35" cy="47" r="2.2" fill={TEAL2} /><rect x="26" y="38" width="7" height="6" fill={DUSK} />
      </Art>
    </>
  ),
  hall: (
    <>
      <Art side="l" w={112}>
        <rect x="6" y="37" width="84" height="4.5" rx="2.2" fill={WOOD2} />
        <path d="M19 41q-8 2-9 10v36h23V51q-1-8-9-10z" fill={TEAL} /><path d="M17 41l4.5 10 4.5-10z" fill="#083F3D" /><rect x="20.7" y="51" width="1.6" height="36" fill="#083F3D" />
        <path d="M46 41q-7 2-8 9v23h21V50q-1-7-8-9z" fill={PLUM} /><path d="M44 41l4.5 8 4.5-8z" fill="#74485A" />
        <rect x="65" y="41" width="7.5" height="33" rx="1" fill={CLAY} /><path d="M65 74v5M67.5 74v5M70 74v5M72.5 74v5" stroke={CLAY} strokeWidth="1.2" />
        <path d="M77 46h14q-1-9-7-9t-7 9z" fill={KRAFT} /><rect x="76" y="44" width="16" height="3.5" rx="1.7" fill={KRAFT2} /><circle cx="84" cy="35" r="2.8" fill={CARD} />
        <Shadow x={48} w={46} />
        <rect x="9" y="103" width="4.5" height="13" fill={WOOD2} /><rect x="66" y="103" width="4.5" height="13" fill={WOOD2} /><rect x="5" y="99" width="70" height="5" rx="1.5" fill={WOOD} />
        <path d="M22 105h7v6h6q2.5 0 2.5 5H22z" fill={CLAY2} /><path d="M41 107h6v4h6q2.5 0 2.5 5H41z" fill={INK} />
        <path d="M77 116v-6q0-2.5 2.5-2.5H91v-3q0-2.5 2.5-2.5h2q2.5 0 2.5 2.5v11.5z" fill={SAGE2} />
        <path d="M100 58l5 56" stroke={INK} strokeWidth="2" strokeLinecap="round" /><path d="M97.5 62l6-1.5 3.5 36q-4 2-6.5-.5z" fill={BLUE} /><path d="M100 58q-1-5 3-5" stroke={INK} strokeWidth="2" fill="none" strokeLinecap="round" />
      </Art>
      <Art side="r" w={74}>
        <Glow x={11} y={50} r={17} />
        <rect x="9.5" y="56" width="3.5" height="6" fill={INK} /><path className="h-lamp" d="M4.5 56l2.5-11h8.5l2.5 11z" />
        <rect x="22" y="20" width="49" height="96" rx="2" fill={CARD} /><rect x="26" y="24" width="41" height="92" rx="1.5" fill={TEAL} />
        <path d="M35 57V43a11.5 11.5 0 0123 0v14z" fill={DUSK} /><path d="M45.5 31.5h2V57h-2z" fill={TEAL} /><rect x="35" y="46" width="23" height="2" fill={TEAL} />
        <rect x="31" y="64" width="31" height="20" rx="1.5" fill={TEAL2} /><rect x="31" y="88" width="31" height="22" rx="1.5" fill={TEAL2} />
        <rect x="40" y="59" width="13" height="2.5" rx="1.2" fill="#083F3D" /><circle cx="30.5" cy="75" r="2.7" fill={AMBER} />
        <rect x="27" y="113.5" width="39" height="4" rx="1.5" fill={CLAY} />
      </Art>
    </>
  ),
  basement: (
    <>
      <Art side="l" w={136} h={110}>
        <Shadow x={66} w={62} y={106} />
        <rect x="6" y="16" width="3" height="90" fill={STEEL} /><rect x="71" y="16" width="3" height="90" fill={STEEL} />
        {[16, 40, 62, 84].map((y) => <rect key={y} x="6" y={y} width="68" height="3" fill={STEEL} />)}
        <rect x="12" y="28" width="9" height="12" rx="2" fill={CLAY} /><rect x="23" y="28" width="9" height="12" rx="2" fill={AMBER} opacity=".85" /><rect x="34" y="28" width="9" height="12" rx="2" fill={PLUM} />
        <rect x="12" y="26" width="9" height="3" fill={CARD} /><rect x="23" y="26" width="9" height="3" fill={CARD} /><rect x="34" y="26" width="9" height="3" fill={CARD} /><rect x="48" y="25" width="21" height="15" fill={KRAFT} /><rect x="48" y="25" width="21" height="3.5" fill={KRAFT2} />
        <rect x="12" y="50" width="13" height="12" fill={CARD} /><rect x="12" y="54" width="13" height="4" fill={TEAL2} /><rect x="28" y="51" width="12" height="11" fill={CARD} /><rect x="28" y="55" width="12" height="3.5" fill={CLAY} /><rect x="45" y="47" width="24" height="15" rx="1.5" fill={BLUE} /><rect x="44" y="46" width="26" height="4" rx="1.5" fill="#587D8B" />
        <rect x="11" y="69" width="27" height="15" fill={KRAFT} /><rect x="19" y="74" width="11" height="5" fill={CARD} /><path d="M46 84V73l3-4h5l3 4v11z" fill={SAGE} /><rect x="60" y="72" width="9" height="12" rx="1.5" fill={CARD} />
        <rect x="11" y="90" width="28" height="16" rx="2" fill={KRAFT2} /><rect x="44" y="92" width="25" height="14" fill={SAGE3} />
        <path d="M90 62l2-10h25l2 10z" fill={KRAFT} /><circle cx="98" cy="51" r="5" fill={PLUM} /><circle cx="107" cy="50" r="5.5" fill={CARD} /><circle cx="113" cy="52.5" r="3.5" fill={BLUE} />
        <rect x="84" y="62" width="42" height="44" rx="3" fill={CARD} /><path d="M84 71V65q0-3 3-3h36q3 0 3 3v6z" fill="#E6E2D6" /><circle cx="91" cy="66.5" r="1.8" fill={TEAL2} /><rect x="108" y="65" width="13" height="3" rx="1.5" fill={STEEL} />
        <circle cx="105" cy="89" r="12.5" fill={STEEL} /><circle cx="105" cy="89" r="9" fill="#9CB7C0" /><path d="M99 92q6 4 12 0" stroke={CARD} strokeWidth="1.6" fill="none" strokeLinecap="round" />
      </Art>
      <Art side="c" w={100} h={110}>
        <Shadow x={48} w={44} y={106} />
        {[[14, 100], [27, 100], [40, 100], [53, 100], [20.5, 89], [33.5, 89], [46.5, 89], [27, 78], [40, 78]].map(([x, y]) => (
          <g key={`${x} ${y}`}><circle cx={x} cy={y} r="6.3" fill={WOOD} /><circle cx={x} cy={y} r="2.6" fill="#D8B88A" /></g>
        ))}
        <path d="M68 44q0-9 6-9M90 44q0-9-6-9" stroke={CLAY2} strokeWidth="2.6" fill="none" strokeLinecap="round" />
        {[66.5, 76.5, 86.5].map((x) => <rect key={x} x={x} y="42" width="5.5" height="64" rx="2" fill={CLAY} />)}
        <rect x="64" y="54" width="30" height="3.5" fill={WOOD2} /><rect x="64" y="90" width="30" height="3.5" fill={WOOD2} />
      </Art>
      <Art side="r" w={160} h={110}>
        <path className="h-glow" d="M131 44l-28 22h54z" fill={AMBER} fillOpacity=".34" />
        <rect x="18" y="14" width="68" height="30" rx="2" fill="#AEB4AF" />
        <rect x="28" y="20" width="3" height="20" fill={WOOD} /><rect x="23" y="18" width="13" height="6" rx="1" fill={INK} />
        <rect x="44" y="24" width="3" height="16" fill={STEEL} /><circle cx="45.5" cy="22" r="4.2" fill={STEEL} /><circle cx="45.5" cy="20.5" r="1.8" fill="#AEB4AF" />
        <rect x="56.5" y="19" width="2" height="11" fill={STEEL} /><rect x="55" y="29" width="5" height="10" rx="2" fill={CLAY} /><rect x="66.5" y="19" width="2" height="11" fill={STEEL} /><rect x="65" y="29" width="5" height="10" rx="2" fill={TEAL2} />
        <circle cx="78" cy="27" r="4.5" fill={AMBER} opacity=".85" /><circle cx="78" cy="27" r="1.8" fill="#AEB4AF" />
        <Shadow x={82} w={72} y={106} />
        <rect x="18" y="71" width="6" height="35" fill={WOOD2} /><rect x="140" y="71" width="6" height="35" fill={WOOD2} /><rect x="18" y="90" width="128" height="4" fill={WOOD2} />
        <rect x="32" y="77" width="18" height="13" fill={BLUE} /><rect x="31" y="76" width="20" height="3.5" fill="#587D8B" /><rect x="56" y="75" width="24" height="15" fill={KRAFT} /><rect x="110" y="78" width="14" height="12" rx="1.5" fill={CARD} /><rect x="110" y="82" width="14" height="3.5" fill={CLAY} />
        <rect x="12" y="66" width="140" height="6" rx="1.5" fill={WOOD} />
        <path d="M34 50v-4.5q0-2 2-2h15q2 0 2 2V50" stroke={INK} strokeWidth="2.6" fill="none" />
        <rect x="24" y="49" width="39" height="17" rx="2" fill={RED} /><rect x="24" y="54.5" width="39" height="2.2" fill="#9E2620" /><rect x="41" y="53" width="5" height="6" rx="1" fill={CARD} />
        <path d="M74 55h17v6.5h-6.5V66h-5.5v-4.5H74z" fill={TEAL2} /><rect x="91" y="56.5" width="5" height="3.5" fill={INK} /><rect x="96" y="57.7" width="6" height="1.1" fill={STEEL} />
        <rect x="141" y="62" width="9" height="4" rx="1" fill={INK} /><path d="M146 63V50l-11-9" stroke={INK} strokeWidth="2" fill="none" strokeLinejoin="round" /><path className="h-lamp" d="M137 36l-10 6.5 4.5 7 10-6.5z" />
      </Art>
    </>
  ),
  garage: (
    <>
      <Art side="l" w={124}>
        <Shadow x={60} w={54} />
        <circle cx="30" cy="96" r="18.5" fill="none" stroke={INK} strokeWidth="3" /><circle cx="90" cy="96" r="18.5" fill="none" stroke={INK} strokeWidth="3" />
        <circle cx="30" cy="96" r="14.5" fill="none" stroke={STEEL} strokeWidth=".8" /><circle cx="90" cy="96" r="14.5" fill="none" stroke={STEEL} strokeWidth=".8" />
        <path d="M30 96l20-27h32l8 27M50 69l11 27H30M61 96l21-27" stroke={CLAY} strokeWidth="3.6" fill="none" strokeLinejoin="round" strokeLinecap="round" />
        <path d="M50 69l-3-8M82 69l-2.5-11" stroke={INK} strokeWidth="2.6" strokeLinecap="round" /><rect x="39" y="58" width="15" height="4" rx="2" fill={INK} />
        <path d="M72 57q9-2 15 2" stroke={INK} strokeWidth="2.8" fill="none" strokeLinecap="round" /><circle cx="61" cy="96" r="3.5" fill={INK} /><circle cx="30" cy="96" r="2.2" fill={INK} /><circle cx="90" cy="96" r="2.2" fill={INK} />
        <path d="M86 62h17l-2 13H88z" fill={KRAFT} /><rect x="85" y="61" width="19" height="3" rx="1.5" fill={KRAFT2} />
      </Art>
      <Art side="r" w={70}>
        <path className="h-glow" d="M27 41h17l12 26H15z" fill={AMBER} fillOpacity=".3" />
        <rect x="34.5" y="27" width="2" height="7" fill={INK} /><path className="h-lamp" d="M29 34h13l3.5 8h-20z" />
        <rect x="8" y="68" width="58" height="3.5" fill={WOOD2} /><path d="M13 71.5v7l6-7zM61 71.5v7l-6-7z" fill={WOOD2} />
        <rect x="13" y="56" width="12" height="12" fill={CARD} /><rect x="13" y="60" width="12" height="4" fill={CLAY} /><rect x="28" y="58" width="10" height="10" fill={CARD} /><rect x="28" y="61.5" width="10" height="3.5" fill={TEAL2} /><rect x="43" y="54" width="19" height="14" fill={KRAFT} />
        <Shadow x={38} w={30} />
        <rect x="34" y="94" width="31" height="11" rx="5.5" fill={INK} /><rect x="34" y="105" width="31" height="11" rx="5.5" fill={INK} /><rect x="42" y="97.5" width="15" height="4" rx="2" fill={STEEL} /><rect x="42" y="108.5" width="15" height="4" rx="2" fill={STEEL} />
        <path d="M8 100h15v16H8z" fill={SAGE} /><path d="M23 104l8-7 2 2-7 9z" fill={SAGE} /><path d="M9 100q6.5-9 13 0" stroke={SAGE2} strokeWidth="2.2" fill="none" />
      </Art>
    </>
  ),
  car: (
    <Art w={196} h={84}>
      <path className="h-glow" d="M10 53L0 49v24l10-13z" fill={AMBER} fillOpacity=".45" />
      <ellipse cx="98" cy="79" rx="92" ry="3" fill={INK} opacity=".18" />
      <path d="M92 16h60M100 16v4M122 16v4M144 16v4" stroke={INK} strokeWidth="2" strokeLinecap="round" />
      <path d="M8 68V55q0-7 9-8.5L52 42l17-19q3-3 9-3h88q8 0 10 7l7 20q5 2 5 8v13z" fill={BLUE} />
      <path d="M8 62h180v6H8z" fill="#567A88" />
      <path d="M136 26h28q6 0 7.5 5l6.5 16 1 15h-43z" fill={CARD} /><path d="M136 26h28q6 0 7.5 5l1.5 4h-37z" fill="#E9E3D5" />
      <rect x="141" y="44" width="19" height="18" rx="2" fill={CLAY} /><rect x="141" y="50" width="19" height="2" fill={CLAY2} /><path d="M147 44v-3h7v3" stroke={CLAY2} strokeWidth="1.6" fill="none" />
      <rect x="162" y="51" width="13" height="11" fill={KRAFT} /><rect x="162" y="51" width="13" height="3" fill={KRAFT2} /><circle cx="168" cy="46.5" r="4.5" fill={PLUM} /><rect x="143" y="36" width="13" height="8" rx="1" fill={SAGE} />
      <path d="M59 42l14-16h25v16z" fill="#DCE9EA" /><rect x="102" y="26" width="30" height="16" fill="#DCE9EA" />
      <rect x="84" y="31" width="9" height="11" rx="3" fill={TEAL} /><rect x="116" y="31" width="9" height="11" rx="3" fill={TEAL} />
      <path d="M100 42v20" stroke="#567A88" strokeWidth="1.5" /><rect x="86" y="47" width="9" height="2.5" rx="1.2" fill="#567A88" />
      <rect className="h-snow" x="76" y="17.5" width="96" height="4" rx="2" />
      <circle cx="46" cy="68" r="15" fill="#567A88" /><circle cx="150" cy="68" r="15" fill="#567A88" />
      <circle cx="46" cy="68" r="12" fill={INK} /><circle cx="150" cy="68" r="12" fill={INK} /><circle cx="46" cy="68" r="5" fill="#DCD5C6" /><circle cx="150" cy="68" r="5" fill="#DCD5C6" />
      <rect className="h-lamp" x="8" y="51" width="7" height="6" rx="2" /><rect x="183" y="50" width="5" height="7" rx="1.5" fill={RED} />
    </Art>
  ),
  garden: (
    <>
      <Art side="l" w={120} h={150}>
        <ellipse cx="62" cy="146" rx="30" ry="3" fill={INK} opacity=".16" />
        <path d="M57 146V98L42 82l4-3.5 11 11V70h9v24l15-15 4 4-19 20v43z" fill={WOOD2} />
        <circle cx="38" cy="58" r="29" fill={SAGE2} /><circle cx="80" cy="56" r="31" fill={SAGE} /><circle cx="58" cy="35" r="30" fill={SAGE3} />
        <path className="h-snow" d="M34 17a30 30 0 0148 0q-7-3-12 1t-12-1-12 2-12-2z" />
        <path className="h-snow" d="M60 33a31 31 0 0148 6q-8-6-14-2t-13-2-11 1-10-3z" /><path className="h-snow" d="M11 46a29 29 0 0121-17q-3 5-9 6t-6 6-6 5z" />
        <g className="h-snowman">
          <path d="M33 128l9-6M15 128l-9-6" stroke={WOOD2} strokeWidth="1.6" strokeLinecap="round" />
          <circle className="h-snow" cx="24" cy="134" r="11.5" /><circle className="h-snow" cx="24" cy="116" r="8" />
          <rect x="18" y="122" width="12" height="3.2" rx="1.6" fill={CLAY} /><rect x="26.5" y="123" width="3.2" height="9" rx="1.5" fill={CLAY} />
          <circle cx="21.5" cy="114" r="1" fill={INK} /><circle cx="26.5" cy="114" r="1" fill={INK} /><path d="M24 116.5l7 1.5-7 1z" fill={CLAY} />
          <rect x="18.5" y="101" width="11" height="8" rx="1" fill={INK} /><rect x="15.5" y="107.5" width="17" height="2.6" rx="1.3" fill={INK} />
        </g>
      </Art>
      <Art side="r" w={86} h={150}>
        <Glow x={57} y={112} r={17} />
        <ellipse cx="42" cy="146" rx="40" ry="3" fill={INK} opacity=".16" />
        <rect x="10" y="88" width="66" height="58" fill={WOOD} /><path d="M23 88v58M36 88v58M49 88v58M62 88v58" stroke={WOOD2} strokeWidth="1" />
        <path d="M2 91l41-28 41 28z" fill={TEAL} /><path className="h-snow" d="M21 78l22-15 22 15q-6-3-10 1t-11-2-11 2-11-1z" />
        <rect x="17" y="104" width="23" height="42" fill={WOOD2} /><circle cx="36" cy="126" r="1.6" fill={CARD} />
        <rect x="47" y="103" width="20" height="18" rx="1" fill={CARD} /><rect className="h-lamp h-lampd" x="49.5" y="105.5" width="15" height="13" /><rect x="56.2" y="105.5" width="1.6" height="13" fill={CARD} />
        <path d="M80 146l-3-56" stroke={WOOD2} strokeWidth="2.2" strokeLinecap="round" /><path d="M71 90h12M72 90v6M75.5 90v6M79 90v6M82.5 90v6" stroke={STEEL} strokeWidth="1.6" strokeLinecap="round" />
        <ellipse cx="14" cy="70.5" rx="6" ry="4.6" fill={MUTED} /><circle cx="9" cy="67" r="3.2" fill={MUTED} /><path d="M12 71a4 4 0 01-4-5.5q5 0 4 5.5z" fill={CLAY} /><path d="M6 67l-3.5.8 3.5 1.2zM19.5 70.5l5.5 2.5-5.5.5z" fill={INK} />
      </Art>
    </>
  ),
  elsewhere: (
    <Art w={130} h={104}>
      <ellipse cx="64" cy="100" rx="52" ry="3" fill={INK} opacity=".16" />
      <rect x="68" y="56" width="5.5" height="44" fill={WOOD2} /><path d="M73.5 68h25l7 6-7 6h-25z" fill={CARD} /><path d="M73.5 68h3v12h-3z" fill="#E4DCCB" />
      <path d="M50 58V44a11 11 0 0111-11h26a11 11 0 0111 11v14z" fill={TEAL} /><path d="M50 58V44a11 11 0 0122 0v14z" fill={TEAL2} />
      <path className="h-snow" d="M57 34q4-4 9-4h21q6 0 10 5-8-3-14-1t-13-1-13 1z" />
      <rect x="44" y="45" width="15" height="9" fill={CARD} transform="rotate(-9 51 49)" /><path d="M44.5 46.5l7 4 7.5-6.5" stroke="#DCD5C6" strokeWidth="1.2" fill="none" transform="rotate(-9 51 49)" />
      <rect x="92" y="26" width="2.6" height="20" fill={INK} /><path className="h-lamp" d="M94.6 26h12v8.5h-12z" />
      <path d="M18 78l-7-8h15l5 8zM54 78l7-8H47l-5 8z" fill={KRAFT2} /><circle cx="43" cy="75" r="5.5" fill={PLUM} /><rect x="24" y="64" width="4.5" height="14" rx="1" fill={BLUE} /><path d="M26 64q0-6 6-6" stroke={BLUE} strokeWidth="2.2" fill="none" strokeLinecap="round" />
      <rect x="18" y="78" width="36" height="22" fill={KRAFT} /><rect x="33" y="78" width="6" height="22" fill="#DDBD8C" /><rect x="22" y="86" width="9" height="7" fill={CARD} />
      <rect x="113" y="92" width="2.6" height="8" fill={WOOD2} /><path d="M114.3 62l8 14h-4.5l7 12h-21l7-12h-4.5z" fill={SAGE2} /><path className="h-snow" d="M114.3 62l4.5 8q-2.5-1.5-4.5 0t-4.5 0z" />
    </Art>
  ),
  door: (
    <Art w={110} h={124}>
      <path d="M-6 118a64 27 0 01128 0z" fill="#AFC2C3" /><ellipse className="h-snow" cx="58" cy="97" rx="30" ry="5" opacity=".7" />
      <path d="M22 96l5 9h-3l5 9H15l5-9h-3zM99 99l4 8h-2.5l4 7H93.5l4-7H95z" fill="#8FA9A8" />
      <Glow x={84} y={34} r={25} />
      <rect x="0" y="110" width="64" height="8" rx="1.5" fill="#E3DDD0" /><rect x="0" y="115" width="64" height="3" fill="#C4BCAB" />
      <rect x="5" y="107" width="40" height="4" rx="1.5" fill={CLAY} /><path d="M13 107v4M21 107v4M29 107v4M37 107v4" stroke={CLAY2} strokeWidth="1.5" />
      <path d="M24 88h8v12h6.5q3 0 3 6.5H24z" fill="#083F3D" /><path d="M13 86h8.5v13h7q3 0 3 7.5H13z" fill={TEAL} /><rect x="13" y="86" width="8.5" height="3" fill={TEAL2} />
      <path d="M52 104h15l-2 14H54z" fill={CLAY} /><rect x="51" y="102.5" width="17" height="3.5" rx="1" fill={CLAY2} />
      <path d="M59.5 66l8 13h-4l7 11.5h-5l6 12H47.5l6-12h-5l7-11.5h-4z" fill={SAGE2} /><path className="h-snow" d="M59.5 66l4.5 7.5q-2.5-1.5-4.5 0t-4.5 0zM52 85l-3.5 5.5q3-1.5 5.5 0zM67 85l3.5 5.5q-3-1.5-5.5 0z" />
      <rect x="82.5" y="44" width="3" height="74" fill={INK} /><rect x="77.5" y="114" width="13" height="4" rx="1.5" fill={INK} />
      <path d="M75 27l9-8 9 8z" fill={INK} /><rect className="h-lamp" x="78" y="27" width="12" height="15" /><rect x="83.2" y="27" width="1.6" height="15" fill={INK} opacity=".55" /><rect x="76.5" y="41" width="15" height="3.5" rx="1" fill={INK} />
      <path className="h-snow" d="M79 23.5l5-4.5 5 4.5q-2.5-1-5 0t-5 0z" />
    </Art>
  ),
  kids: (
    <>
      <Art side="l" w={128}>
        <path d="M6 28q29 14 58 0q29 14 58 0" stroke={INK} strokeWidth="1" fill="none" /><circle cx="6" cy="28" r="1.6" fill={INK} /><circle cx="122" cy="28" r="1.6" fill={INK} />
        {[[16, 32.5, CLAY], [30.5, 34.5, TEAL2], [45, 32.5, PLUM], [74, 32.5, BLUE], [88.5, 34.5, CLAY], [103, 32.5, SAGE]].map(([x, y, f]) => <path key={x} d={`M${x} ${y}h9l-4.5 10z`} fill={f} />)}
        <Shadow x={62} w={58} />
        <rect x="8" y="50" width="5" height="66" rx="2" fill={WOOD2} /><rect x="112" y="50" width="5" height="66" rx="2" fill={WOOD2} />
        <rect x="8" y="68" width="109" height="6" rx="1.5" fill={WOOD} /><rect x="8" y="102" width="109" height="6" rx="1.5" fill={WOOD} />
        <rect x="14" y="60" width="96" height="9" rx="3" fill="#E9E3D5" /><rect x="14" y="94" width="96" height="9" rx="3" fill="#E9E3D5" />
        <rect x="17" y="54" width="22" height="9" rx="4.5" fill={CARD} /><rect x="17" y="88" width="22" height="9" rx="4.5" fill={CARD} />
        <rect x="44" y="57" width="52" height="12" rx="4" fill={CLAY} /><rect x="44" y="91" width="52" height="12" rx="4" fill={TEAL2} />
        <path d="M101 74v42M101 85h12M101 96h12" stroke={WOOD2} strokeWidth="2.6" fill="none" />
      </Art>
      <Art side="r" w={80}>
        <Glow x={61.5} y={50} r={19} />
        <Shadow x={42} w={38} />
        <path d="M3 108q19 12 38 0" stroke={WOOD2} strokeWidth="3" fill="none" strokeLinecap="round" />
        <path d="M15 96l-4 15M29 96l4 15" stroke={CLAY2} strokeWidth="3" strokeLinecap="round" />
        <ellipse cx="22" cy="93" rx="12" ry="6.5" fill={CLAY} /><path d="M27 92l4-15 9-2 3 6-6 3-1 9z" fill={CLAY} /><path d="M32 77l1-5 3 4z" fill={CLAY2} />
        <circle cx="38" cy="78.5" r="1" fill={INK} /><rect x="17" y="86" width="9" height="4" rx="2" fill={TEAL2} />
        <path d="M30 78l-3 10M10 91q-6 3-5 10" stroke={PLUM} strokeWidth="2.6" fill="none" strokeLinecap="round" />
        <rect x="46" y="64" width="32" height="52" rx="2" fill={WOOD2} /><rect x="49" y="67" width="26" height="46" fill="#A87A4C" />
        <rect x="49" y="81" width="26" height="2.6" fill={WOOD2} /><rect x="49" y="97" width="26" height="2.6" fill={WOOD2} />
        <circle cx="56" cy="76.5" r="4.5" fill={CLAY} /><rect x="63" y="72" width="9" height="9" fill={TEAL2} />
        <rect x="51" y="85" width="4" height="12" fill={BLUE} /><rect x="56" y="87" width="4" height="10" fill={CARD} /><rect x="61" y="84" width="4" height="13" fill={PLUM} /><circle cx="70" cy="93.5" r="3.5" fill={SAGE} />
        <rect x="51" y="102" width="22" height="11" fill={KRAFT} /><rect x="47" y="57" width="7" height="7" fill={BLUE} /><rect x="70" y="58" width="6" height="6" fill={CLAY} />
        <rect x="60.5" y="56" width="2" height="8" fill={INK} /><path className="h-lamp" d="M54 58l3.5-13h8l3.5 13z" />
      </Art>
    </>
  ),
  guest: (
    <>
      <Art side="l" w={128}>
        <rect x="40" y="34" width="28" height="22" rx="1.5" fill={WOOD2} /><rect x="43" y="37" width="22" height="16" fill={CARD} /><circle cx="54" cy="45" r="4" fill={CLAY} />
        <Shadow x={64} w={60} />
        <rect x="5" y="58" width="10" height="58" rx="3.5" fill={TEAL2} />
        <rect x="10" y="98" width="88" height="10" rx="2" fill={WOOD} /><rect x="14" y="108" width="5" height="8" fill={WOOD2} /><rect x="89" y="108" width="5" height="8" fill={WOOD2} />
        <rect x="12" y="88" width="84" height="12" rx="4" fill={CARD} /><rect x="16" y="77" width="27" height="14" rx="6.5" fill={CARD} /><path d="M18 88q12 4 24 0" stroke="#E4DCCB" strokeWidth="1.6" fill="none" />
        <path d="M40 102V92q0-11 11-11h36q9 0 9 9v12z" fill={SAGE3} /><rect x="40" y="96" width="56" height="3" fill={SAGE} />
        <rect x="68" y="75" width="20" height="5" rx="1.5" fill={CARD} /><rect x="70" y="70.5" width="16" height="5" rx="1.5" fill={BLUE} />
        <path d="M107 86v-7h10v7" stroke={CLAY2} strokeWidth="2" fill="none" /><rect x="100" y="85" width="24" height="29" rx="3" fill={CLAY} /><rect x="100" y="97" width="24" height="2.5" fill={CLAY2} /><rect x="100" y="105" width="24" height="2.5" fill={CLAY2} />
        <circle cx="105" cy="114.5" r="2" fill={INK} /><circle cx="119" cy="114.5" r="2" fill={INK} />
        <path d="M112 85l2 4" stroke={INK} strokeWidth=".9" /><path d="M112.5 88h7l2.5 3-2.5 3h-7z" fill={AMBER} />
      </Art>
      <Art side="r" w={64}>
        <Glow x={22} y={76} />
        <Shadow x={34} w={28} />
        <rect x="10" y="92" width="24" height="24" rx="2" fill={WOOD} /><rect x="13" y="97" width="18" height="7" rx="1" fill={WOOD2} /><circle cx="22" cy="100.5" r="1.3" fill={CARD} />
        <rect x="21" y="82" width="2" height="10" fill={INK} /><path className="h-lamp" d="M14 84l3.5-13h9l3.5 13z" />
        <path d="M42 100h16l-2 16H44z" fill={CLAY} /><path d="M50 100q-12-8-10-22 9 6 10 22zM50 100q10-10 8-26-9 8-8 26zM50 100q-2-18 0-32 5 14 0 32z" fill={SAGE2} />
      </Art>
    </>
  ),
  dining: (
    <>
      <Art side="l" w={128}>
        <path className="h-glow" d="M52 58h24l16 26H36z" fill={AMBER} fillOpacity=".3" />
        <circle cx="64" cy="3" r="2.5" fill={INK} /><rect x="63.2" y="3" width="1.6" height="43" fill={INK} /><path className="h-lamp" d="M49 59q0-14 15-14t15 14z" />
        <Shadow x={64} w={60} />
        <rect x="4" y="60" width="5" height="56" rx="2" fill="#74485A" /><rect x="4" y="93" width="23" height="5" rx="2" fill={PLUM} /><rect x="22.5" y="98" width="4" height="18" fill="#74485A" />
        <rect x="119" y="60" width="5" height="56" rx="2" fill="#74485A" /><rect x="101" y="93" width="23" height="5" rx="2" fill={PLUM} /><rect x="101.5" y="98" width="4" height="18" fill="#74485A" />
        <rect x="33" y="89" width="5" height="27" fill={WOOD2} /><rect x="90" y="89" width="5" height="27" fill={WOOD2} /><rect x="24" y="84" width="80" height="5.5" rx="1.5" fill={WOOD} />
        <ellipse cx="42" cy="83" rx="9" ry="2" fill={CARD} /><ellipse cx="86" cy="83" rx="9" ry="2" fill={CARD} />
        <path d="M58.5 84l1.5-10h8l1.5 10z" fill={BLUE} /><circle cx="61" cy="70.5" r="3.4" fill={CLAY} /><circle cx="67.5" cy="69" r="3.4" fill={AMBER} /><circle cx="64" cy="65" r="3" fill={CARD} />
      </Art>
      <Art side="r" w={70}>
        <rect x="18" y="34" width="36" height="27" rx="1.5" fill={CARD} /><rect x="21" y="37" width="30" height="21" fill={SAGE3} /><circle cx="36" cy="49" r="5" fill={CLAY} /><path d="M36 44v-3" stroke={WOOD2} strokeWidth="1.4" />
        <Shadow x={36} w={32} />
        <rect x="10" y="111" width="4" height="5" fill={WOOD2} /><rect x="58" y="111" width="4" height="5" fill={WOOD2} />
        <rect x="6" y="80" width="60" height="32" rx="2" fill={WOOD} /><rect x="9.5" y="84" width="26" height="24" rx="1" fill={WOOD2} /><rect x="37" y="84" width="26" height="24" rx="1" fill={WOOD2} />
        <circle cx="32" cy="96" r="1.3" fill={CARD} /><circle cx="40.5" cy="96" r="1.3" fill={CARD} />
        <rect x="12" y="77.5" width="18" height="2.5" rx="1.2" fill={CARD} /><rect x="13" y="75" width="16" height="2.5" rx="1.2" fill="#E9E3D5" /><rect x="12" y="72.5" width="18" height="2.5" rx="1.2" fill={CARD} />
        <path d="M44 80V68q0-2 2-2h7q2 0 2 2v12z" fill={CLAY} /><path d="M55 70q4 0 4 3.5T55 77" stroke={CLAY} strokeWidth="1.6" fill="none" />
      </Art>
    </>
  ),
  gym: (
    <>
      <Art side="l" w={128}>
        <circle cx="26" cy="46" r="10" fill={CARD} /><path d="M26 46v-6M26 46l4.5 2.5" stroke={INK} strokeWidth="1.5" strokeLinecap="round" />
        <Shadow x={64} w={60} />
        <rect x="4" y="112.5" width="50" height="3.5" rx="1.7" fill={TEAL2} /><circle cx="33" cy="98" r="14.5" fill={BLUE} /><path d="M24 91q4-6 10-6" stroke="#9CB7C0" strokeWidth="2.4" fill="none" strokeLinecap="round" />
        <circle cx="11" cy="107" r="5.5" fill={PLUM} /><circle cx="11" cy="107" r="2" fill="#74485A" />
        <circle cx="74" cy="97" r="15" fill={STEEL} /><circle cx="74" cy="97" r="10" fill="#AEB4AF" />
        <path d="M62 114h60M74 97l31 9M105 114V68M79 84l4-27" stroke={INK} strokeWidth="3.4" strokeLinecap="round" fill="none" />
        <circle cx="74" cy="97" r="2.6" fill={INK} /><path d="M76 56h14" stroke={CLAY} strokeWidth="4.5" strokeLinecap="round" /><rect x="96" y="63" width="18" height="6" rx="3" fill={CLAY} />
        <path d="M93 103l4 7" stroke={INK} strokeWidth="2.4" strokeLinecap="round" /><rect x="93" y="109" width="9" height="3" rx="1.5" fill={CLAY} />
      </Art>
      <Art side="r" w={70}>
        <Glow x={39} y={38} r={18} />
        <rect className="h-lamp" x="28" y="33" width="22" height="7" rx="3.5" />
        <Shadow x={38} w={30} />
        <rect x="16" y="68" width="3" height="48" fill={STEEL} /><rect x="59" y="68" width="3" height="48" fill={STEEL} /><rect x="13" y="82" width="52" height="3" fill={INK} /><rect x="13" y="104" width="52" height="3" fill={INK} />
        {[[23, 72, CLAY], [43, 72, TEAL2], [23, 94, PLUM], [43, 94, BLUE]].map(([x, y, f]) => (
          <g key={`${x} ${y}`} fill={f}><rect x={x} y={y} width="5" height="10" rx="1.5" /><rect x={x + 11} y={y} width="5" height="10" rx="1.5" /><rect x={x + 5} y={y + 3.5} width="6" height="3" fill={STEEL} /></g>
        ))}
        <circle cx="7" cy="109.5" r="6.5" fill={INK} /><path d="M3 103q4-9 8 0" stroke={INK} strokeWidth="2.4" fill="none" />
      </Art>
    </>
  ),
  laundry: (
    <>
      <Art side="l" w={128}>
        <path d="M2 34q62 10 124 0" stroke={INK} strokeWidth="1" fill="none" />
        <path d="M17 38l7-2 4 3 4-3 7 2-3 7-3-1.5V58H24V43.5L20 45z" fill={CARD} />
        <rect x="52" y="39" width="18" height="21" fill={CLAY} /><rect x="52" y="52" width="18" height="2.5" fill={CARD} opacity=".65" />
        <path d="M84 39h7v12l5 3q1 4-3 4h-9zM100 38h7v12l5 3q1 4-3 4h-9z" fill={BLUE} />
        <Shadow x={56} w={52} />
        <rect x="38" y="59" width="10" height="13" rx="2" fill={TEAL2} /><rect x="41" y="56" width="4" height="4" fill={CARD} />
        <rect x="8" y="72" width="42" height="44" rx="3" fill={CARD} /><path d="M8 81v-6q0-3 3-3h36q3 0 3 3v6z" fill="#E6E2D6" /><circle cx="15" cy="76.5" r="1.8" fill={TEAL2} /><rect x="32" y="75" width="13" height="3" rx="1.5" fill={STEEL} />
        <circle cx="29" cy="99" r="12.5" fill={STEEL} /><circle cx="29" cy="99" r="9" fill="#9CB7C0" /><path d="M23 102q6 4 12 0" stroke={CARD} strokeWidth="1.6" fill="none" strokeLinecap="round" />
        <circle cx="72" cy="92" r="6" fill={PLUM} /><circle cx="82" cy="90" r="7" fill={CARD} /><circle cx="91" cy="93" r="5.5" fill={BLUE} />
        <path d="M61 96h40l-4 20H65z" fill={KRAFT} /><rect x="59" y="94" width="44" height="4" rx="2" fill={KRAFT2} /><path d="M72 102v10M81 102v10M90 102v10" stroke={KRAFT2} strokeWidth="1.6" />
      </Art>
      <Art side="r" w={70}>
        <Glow x={36} y={36} r={18} />
        <rect className="h-lamp" x="25" y="31" width="22" height="7" rx="3.5" />
        <rect x="10" y="62" width="50" height="3.5" fill={WOOD2} /><path d="M15 65.5v6l5-6zM55 65.5v6l-5-6z" fill={WOOD2} />
        <rect x="15" y="56" width="18" height="6" rx="1.5" fill={CARD} /><rect x="15" y="50" width="18" height="6" rx="1.5" fill={SAGE3} /><rect x="40" y="48" width="9" height="14" rx="2" fill={CLAY} /><rect x="42.5" y="45" width="4" height="4" fill={CARD} />
        <Shadow x={36} w={30} />
        <path d="M18 92l32 24M52 92L20 116" stroke={STEEL} strokeWidth="2.4" strokeLinecap="round" />
        <path d="M6 86h52q6 0 6 3t-6 3H6z" fill={BLUE} />
        <path d="M22 86q1-10 11-10h13v10z" fill={CLAY2} /><path d="M30 76q0-5 5-5h9" stroke={INK} strokeWidth="2.2" fill="none" strokeLinecap="round" />
      </Art>
    </>
  ),
  storage: (
    <>
      <Art side="l" w={128}>
        <Shadow x={64} w={60} />
        <rect x="20" y="19" width="32" height="11" rx="5.5" fill={TEAL2} /><rect x="29" y="19" width="3" height="11" fill={TEAL} /><rect x="40" y="19" width="3" height="11" fill={TEAL} />
        <rect x="6" y="30" width="4" height="86" fill={WOOD2} /><rect x="92" y="30" width="4" height="86" fill={WOOD2} />
        {[30, 58, 86].map((y) => <rect key={y} x="6" y={y} width="90" height="4" fill={WOOD} />)}
        <rect x="14" y="40" width="26" height="18" fill={KRAFT} /><rect x="14" y="40" width="26" height="4" fill={KRAFT2} /><rect x="44" y="45" width="18" height="13" fill="#DDBD8C" /><path d="M67 58V47l3-4h13l3 4v11z" fill={SAGE} />
        <path d="M23 68v-4h12v4" stroke={CLAY2} strokeWidth="1.8" fill="none" /><rect x="14" y="68" width="30" height="18" rx="2.5" fill={CLAY} /><rect x="14" y="75" width="30" height="2.5" fill={CLAY2} />
        <rect x="48" y="72" width="18" height="14" fill={CARD} /><rect x="48" y="77" width="18" height="4" fill={TEAL2} /><rect x="70" y="70" width="8" height="16" rx="2" fill={BLUE} /><rect x="80" y="74" width="8" height="12" rx="2" fill={PLUM} />
        <rect x="12" y="95" width="34" height="21" fill={KRAFT2} /><rect x="22" y="102" width="13" height="6" fill={CARD} /><rect x="50" y="99" width="27" height="17" rx="1.5" fill={BLUE} /><rect x="49" y="97" width="29" height="4.5" rx="1.5" fill="#587D8B" />
        <rect x="100" y="94" width="26" height="22" fill={KRAFT} /><rect x="111" y="94" width="4" height="22" fill="#DDBD8C" /><rect x="103" y="77" width="20" height="17" fill="#DDBD8C" /><rect x="103" y="77" width="20" height="4" fill={KRAFT} />
      </Art>
      <Art side="r" w={70}>
        <path className="h-glow" d="M4 41h14l11 24H-7z" fill={AMBER} fillOpacity=".3" />
        <rect x="10" y="27" width="2" height="7" fill={INK} /><path className="h-lamp" d="M4.5 34h13l3.5 8h-20z" />
        <Shadow x={40} w={28} />
        <path d="M30 116V34M56 116V34" stroke={WOOD2} strokeWidth="3.6" strokeLinecap="round" />
        {[44, 58, 72, 86, 100].map((y) => <rect key={y} x="30" y={y} width="26" height="3" fill={WOOD} />)}
        <path d="M6 101h16l-2 15H8z" fill={BLUE} /><path d="M7 101q7-11 14 0" stroke={STEEL} strokeWidth="1.6" fill="none" />
      </Art>
    </>
  ),
  room: (
    <>
      <Art side="l" w={128}>
        <rect x="26" y="30" width="34" height="25" rx="1.5" fill={CARD} /><rect x="29" y="33" width="28" height="19" fill={DUSK} /><circle cx="49" cy="40" r="3.5" fill={CARD} /><path d="M29 52l9-8 7 5 5-3 7 6z" fill={SAGE} />
        <Glow x={101} y={72} r={22} />
        <ellipse cx="62" cy="116.5" rx="58" ry="3.2" fill={CLAY} opacity=".5" />
        <rect x="18" y="109" width="5" height="7" fill={WOOD2} /><rect x="65" y="109" width="5" height="7" fill={WOOD2} />
        <rect x="17" y="62" width="54" height="44" rx="13" fill={SAGE2} /><rect x="22" y="92" width="44" height="17" rx="5" fill={SAGE} />
        <rect x="11" y="82" width="14" height="29" rx="6.5" fill={SAGE2} /><rect x="63" y="82" width="14" height="29" rx="6.5" fill={SAGE2} />
        <rect x="35" y="77" width="18" height="16" rx="4.5" fill="#EAD9B6" transform="rotate(-8 44 85)" />
        <rect x="99.5" y="92" width="3" height="22" fill={WOOD2} /><rect x="91" y="113" width="20" height="3" rx="1.5" fill={WOOD2} /><rect x="84" y="88" width="34" height="4.5" rx="2" fill={WOOD} />
        <rect x="87" y="84.5" width="11" height="3.5" fill={CLAY} /><rect x="100" y="77" width="2" height="11" fill={INK} /><path className="h-lamp" d="M91 79l4.5-15h11l4.5 15z" />
      </Art>
      <Art side="r" w={64}>
        <Shadow x={34} w={22} />
        <path d="M34 98V50" stroke={WOOD2} strokeWidth="2.4" />
        <ellipse cx="23" cy="84" rx="7" ry="11" fill={SAGE} transform="rotate(-50 23 84)" /><ellipse cx="46" cy="82" rx="7" ry="11" fill={SAGE2} transform="rotate(50 46 82)" />
        <ellipse cx="24" cy="62" rx="9" ry="14" fill={SAGE2} transform="rotate(-28 24 62)" /><ellipse cx="45" cy="58" rx="9" ry="14" fill={SAGE} transform="rotate(26 45 58)" /><ellipse cx="34" cy="43" rx="9" ry="14" fill={SAGE3} />
        <path d="M22 96h24l-3 20H25z" fill={CARD} /><rect x="20.5" y="94" width="27" height="4" rx="1.5" fill="#E9E3D5" />
      </Art>
    </>
  ),
};

// Rooms the home adds itself. Kind -> two wall tones (they take turns when a kind comes twice) and, for the new kinds, a floor.
const WALLS = {
  kids: ['#EFD796', '#B9D0E6', WOOD], guest: ['#D3CDDD', '#DDCFB2', WOOD], dining: ['#B9D3C9', '#E0C3AE', '#A67C52'], gym: ['#D0D5A2', '#C9CCD8', '#868E8A'],
  laundry: ['#ECE4CB', '#CFE0DC', '#7C9DA5'], storage: ['#BFC7C1', '#D0C7B5', '#9A988E'], room: ['#E5C5C2', '#C5CBE0', WOOD],
  bedroom: ['#C6CCDE', '#DBCBAA'], bathroom: ['#C2D5C3', '#D8C7D0'], office: ['#D1C5D7', '#E0CFAE'], living: ['#CBD3B9', '#E4C6B6'], kitchen: ['#C1D1C5', '#E9D6A0'], hall: ['#CAD0C1', '#E1CAB2'],
};
// Only shown in a room that has a storey to itself: something for the long wall between the furniture.
const WINDOW = (
  <svg className="h-art h-c h-win" viewBox="0 0 220 120" preserveAspectRatio="xMidYMax meet">
    <rect x="18" y="42" width="22" height="28" rx="1.5" fill={WOOD2} /><rect x="21" y="45" width="16" height="22" fill={CARD} /><circle cx="29" cy="55" r="4" fill={CLAY} />
    <rect x="45" y="50" width="16" height="16" rx="1.5" fill={WOOD2} /><rect x="47.5" y="52.5" width="11" height="11" fill={SAGE3} />
    <rect x="84" y="32" width="52" height="50" rx="2" fill={CARD} /><rect x="87.5" y="35.5" width="45" height="43" fill={DUSK} />
    <circle cx="122" cy="47" r="4.5" fill={CARD} /><path d="M87.5 78.5V67q11-6 22-1t23-3v15.5z" fill="#8FA9A8" /><rect x="109" y="35.5" width="2" height="43" fill={CARD} />
    <rect x="80" y="81" width="60" height="3.5" rx="1" fill={CARD} />
    <rect x="92" y="96" width="36" height="18" rx="3" fill={CARD} /><path d="M99 99v12M106 99v12M113 99v12M120 99v12" stroke="#DCD5C6" strokeWidth="1.6" />
    <rect x="160" y="64" width="44" height="3.5" fill={WOOD2} /><path d="M165 67.5v6l5-6zM199 67.5v6l-5-6z" fill={WOOD2} />
    <rect x="164" y="50" width="5" height="14" fill={TEAL2} /><rect x="170" y="52" width="5" height="12" fill={CARD} /><rect x="176" y="49" width="4" height="15" fill={CLAY} />
    <path d="M188 56h11l-1.5 8h-8z" fill={CARD} /><path d="M193.5 56q-7-5-5-12 6 4 5 12zM193.5 56q6-5 5-11-6 4-5 11z" fill={SAGE2} />
  </svg>
);

// A free name: spacing and capitals only for Latin letters, they break scripts that join.
const labelClass = (name) => (/[^\u0000-\u024F]/.test(name) ? 'h-label h-raw' : 'h-label');

// kind, name and the layout classes (more) are only given for the rooms the home adds; label is the sign of a room the house always has.
function Room({ id, kind = id, name, label = NAMES[id], more, style, stateOf, children }) {
  const s = stateOf?.(id) ?? {};
  const cls = ['h-room', `h-${kind}`, more, OUTSIDE.has(id) && 'h-out', s.lit && 'h-lit', s.dim && 'h-dim', s.active && 'h-active', s.target && 'h-target'].filter(Boolean).join(' ');
  const content = <div className="h-content">{children?.(id)}</div>;
  return (
    <div className={cls} data-room={id} style={style}>
      <div className="h-wall" aria-hidden="true">{ART[kind]}{more && WINDOW}<i className="h-shade" /></div>
      {more ? <span className={labelClass(name)} dir="auto">{name}</span> : <span className={labelClass(label)}>{label}</span>}
      {/* Under the roof the tags flow between two floats that have the shape of the slopes. */}
      {id === 'attic' ? <div className="h-flow"><i className="h-slope" /><i className="h-slope h-slope-r" />{content}</div> : content}
    </div>
  );
}

// Moon, a pale disc of light behind the house and falling snow. No viewBox: positions are percent, so it fits every layout.
const Sky = ({ up }) => (
  <svg className="h-sky" aria-hidden="true">
    <defs>
      <pattern id="h-flakes" width="212" height="168" patternUnits="userSpaceOnUse">
        {[[18, 24, 1.7], [96, 12, 1.2], [160, 52, 1.8], [60, 78, 1.3], [198, 110, 1.2], [120, 124, 1.7], [28, 142, 1.3], [146, 160, 1.1]].map(([x, y, r]) => <circle key={x} className="h-snow" cx={x} cy={y} r={r} />)}
      </pattern>
    </defs>
    <ellipse className="h-halo" cx="62.5%" cy={310 + up * 80} rx="29%" ry={300 + up * 80} fill="#CBD8D9" />
    <rect className="h-flakes" width="100%" height="100%" fill="url(#h-flakes)" />
    <g className="h-moon">
      <circle r="27" fill={CARD} /><circle cx="-9" cy="-7" r="5" fill="#ECEEE7" /><circle cx="8" cy="6" r="7" fill="#ECEEE7" /><circle cx="6" cy="-13" r="2.6" fill="#ECEEE7" />
      <g fill={CARD} opacity=".9"><rect x="-70" y="20" width="62" height="13" rx="6.5" /><rect x="-56" y="11" width="30" height="14" rx="7" /></g>
    </g>
    {up > 0 && <g className="h-cloud2" fill={CARD} opacity=".6" style={{ '--h-up': up }}><rect x="0" y="9" width="58" height="11" rx="5.5" /><rect x="22" y="0" width="26" height="14" rx="7" /></g>}
    <g className="h-cloud" fill={CARD} opacity=".75"><rect x="0" y="10" width="76" height="13" rx="6.5" /><rect x="18" y="0" width="36" height="16" rx="8" /></g>
  </svg>
);

// Snow on the roof: strokes along the roof line (100 x 100 is the roof, stretched to its box).
const RoofSnow = () => (
  <svg className="h-roofsnow" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
    <path d="M42.5 15L50 0l7.5 15" strokeWidth="9" />
    <path d="M63 26l8.5 17M83 66l6 12M34.5 31l-6 12M19 62l-7.5 15" strokeWidth="7" />
    <path d="M96.5 93l3.5 7M3.5 93L0 100" strokeWidth="8" />
  </svg>
);

const Soil = () => (
  <svg aria-hidden="true">
    <defs>
      <pattern id="h-stones" width="268" height="150" patternUnits="userSpaceOnUse">
        <ellipse cx="30" cy="38" rx="9" ry="5" fill="#B0906F" /><ellipse cx="122" cy="24" rx="5" ry="3" fill="#7E6149" /><ellipse cx="204" cy="62" rx="11" ry="6" fill="#7E6149" />
        <ellipse cx="82" cy="98" rx="7" ry="4" fill="#B0906F" /><ellipse cx="172" cy="116" rx="5" ry="3" fill="#B0906F" /><ellipse cx="240" cy="20" rx="4" ry="2.5" fill="#B0906F" /><ellipse cx="44" cy="134" rx="6" ry="3.5" fill="#7E6149" />
      </pattern>
    </defs>
    <rect y="6" width="100%" height="100%" fill="url(#h-stones)" />
    <svg x="7%" y="64" overflow="visible"><g fill="#E9E0CC" transform="rotate(-18)"><rect x="0" y="3" width="26" height="5" rx="2.5" /><circle cx="1" cy="2.5" r="3.5" /><circle cx="1" cy="8.5" r="3.5" /><circle cx="25" cy="2.5" r="3.5" /><circle cx="25" cy="8.5" r="3.5" /></g></svg>
  </svg>
);

/**
 * @param {{ stateOf?: (id: string) => { lit?: boolean, dim?: boolean, active?: boolean, target?: boolean }, extra?: { id: string, name: string, kind?: string }[], names?: Record<string, string>, children?: (id: string) => any }} props
 *   names: the signs of the rooms in another language (the house picture); a room that is not in it keeps its English one.
 */
export default function House({ stateOf, extra, names, children }) {
  const room = (id) => <Room id={id} label={names?.[id]} stateOf={stateOf}>{children}</Room>;
  // Extra rooms: up to three share one storey under the roof, from four there are two storeys (2 + 2, 3 + 2, 3 + 3).
  const more = (extra ?? []).slice(0, 6);
  const n = more.length, top = n > 3 ? Math.ceil(n / 2) : n, storeys = n > 3 ? 2 : Math.min(n, 1), rows = Math.ceil(n / 2);
  // A storey that was not there at the render before grows in: gs counts storeys, gr the rows of two that phones show.
  const was = useRef(null);
  const g = was.current ?? (was.current = { s: storeys, r: rows, gs: 0, gr: 0 });
  if (g.s !== storeys) { g.gs = storeys > g.s ? storeys : 0; g.s = storeys; }
  if (g.r !== rows) { g.gr = rows > g.r ? rows : 0; g.r = rows; }
  const seen = {};
  return (
    <div className="h-scene">
      <Sky up={storeys} />
      <div className={n ? 'h-plot h-up' : 'h-plot'}>
        <div className="h-hill" aria-hidden="true">
          <svg viewBox="0 0 200 100" preserveAspectRatio="none" fill="#93AC94">
            <rect y="42" width="200" height="58" /><circle cx="6" cy="40" r="30" /><circle cx="56" cy="34" r="34" /><circle cx="108" cy="41" r="29" /><circle cx="156" cy="35" r="33" /><circle cx="198" cy="46" r="26" />
          </svg>
        </div>
        <div className="h-house">
          <div className="h-roof">
            <div className="h-chimney" aria-hidden="true">
              <svg className="h-smoke"><circle cx="17" cy="30" r="5.5" /><circle cx="27" cy="19" r="7" /><circle cx="40" cy="9" r="8.5" /></svg>
            </div>
            <div className="h-roofband" aria-hidden="true" />
            <RoofSnow />
            {room('attic')}
          </div>
          {n > 0 && (
            <div className={`h-extra h-gs${g.gs} h-gr${g.gr}`}>
              <div className="h-more">
                {more.map((x, i) => {
                  const kind = Object.hasOwn(WALLS, x.kind) ? x.kind : 'room';
                  const turn = seen[kind] = (seen[kind] ?? -1) + 1;
                  const [a, b, fl] = WALLS[kind];
                  const cls = `h-xr h-w${6 / (i < top ? top : n - top)}${i === n - 1 && n % 2 ? ' h-odd' : ''}`;
                  return <Room key={x.id} id={x.id} kind={kind} name={x.name} more={cls} style={{ '--wl': turn % 2 ? b : a, ...(fl && { '--fl': fl }) }} stateOf={stateOf}>{children}</Room>;
                })}
              </div>
            </div>
          )}
          <div className="h-floors">
            {room('bedroom')}{room('bathroom')}{room('office')}
            {room('living')}{room('kitchen')}{room('hall')}
          </div>
        </div>
        {room('door')}
        <div className="h-soil" aria-hidden="true"><Soil /></div>
        {room('basement')}
        {room('garage')}{room('car')}{room('garden')}{room('elsewhere')}
        <div className="h-foot" aria-hidden="true" />
      </div>
    </div>
  );
}
