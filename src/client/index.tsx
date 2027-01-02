// Tameru's bar, docked above the message box (the Harness's `conversation.input.dock`): one solid line built the way the Harness's own goal
// bar is, with the strength and the two launchers in it. Its details open as a floating card above it, so the chat and the message box never
// move. The rules are docs/PLUGIN-UI.md in the engine repository, shared with the Hermes plugin. Every class is `tameru-*`.
import { createPortal } from 'react-dom'
import { Component, useCallback, useEffect, useRef, useState } from 'react'
import { gaugeOf, groupsOf, emptyReasonKey, isBeta, pinsOf, problemBanners, readTab, settingsPatch, sizeCells, statusOf, strengthOf, strengthPatch, switchChannel, writeTab, type Json, type ProblemBanner, type StrengthId, type TabId, pinChars } from './model.ts'
import { copy, type Copy } from './text.ts'
import { Drawn, Fragment, Icon, Ring, Tip, focusables, h, isComposingKey, useAnchor, useDismiss } from './ui.ts'

export const inject = ['slots']

const ROUTE = 'api/tameru'
const DOCK_ID = 'dsh-tameru'
const POLL_OPEN_MS = 2000
const POLL_CLOSED_MS = 5000
const CARD_WIDTH = 480
const CARD_HEIGHT = 320
const MENU_WIDTH = 380
const PROBLEM_SEEN_MS = 10_000
const UNDO_MS = 5000
const NOTICE_MS = 5000

const STYLE = `
.tameru, .tameru-card, .tameru-menu { --t-fs: var(--dsh-content-font-size-secondary, 13px); --t-lh: calc(20px + var(--dsh-content-font-delta-secondary, 0px)); --t-fs-s: calc(var(--t-fs) - 1px); --t-lh-s: calc(18px + var(--dsh-content-font-delta-secondary, 0px));
  --t-fg1: var(--dsw-alias-label-primary, currentColor); --t-fg2: var(--dsw-alias-label-secondary, currentColor); --t-fg3: color-mix(in srgb, var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 62%, transparent)) 70%, var(--t-fg1));
  --t-line: var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 16%, transparent)); --t-hover: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 9%, transparent));
  --t-accent: var(--dsw-static-blue-450, #4d6bfe); --t-error: var(--dsw-alias-state-error-primary, #d9534f);
  --t-ring-track: var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 22%, transparent)); --t-ring-fill: var(--t-fg2);
  --t-mono: var(--dsw-font-family-mono, ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace);
  font-size: var(--t-fs); line-height: var(--t-lh); color: var(--t-fg2); box-sizing: border-box; }
.tameru *, .tameru *::before, .tameru *::after, .tameru-card *, .tameru-card *::before, .tameru-card *::after, .tameru-menu *, .tameru-menu *::before, .tameru-menu *::after { box-sizing: border-box; }
:where(.tameru, .tameru-card, .tameru-menu) button { font: inherit; color: inherit; background: transparent; border: 0; cursor: pointer; padding: 0; }
.tameru button:focus-visible, .tameru-card button:focus-visible, .tameru-card input:focus-visible, .tameru-menu button:focus-visible, .tameru-menu input:focus-visible, .tameru-card pre:focus-visible { outline: 2px solid var(--t-accent); outline-offset: 1px; }
.tameru { width: calc(100% - 2 * var(--dsh-composer-side-clearance, 16px) - 4 * var(--dsh-composer-dock-inset, 8px)); margin: 0 auto; container-type: inline-size; }
.tameru-bar { isolation: isolate; position: relative; display: flex; align-items: center; gap: 10px; width: 100%; max-width: calc(var(--dsh-composer-card-max-width, 952px) - 4 * var(--dsh-composer-dock-inset, 8px)); margin: 0 auto; min-height: 36px; padding: 4px 5px 4px 12px;
  border-radius: var(--dsw-radius-md, 10px); --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-panel); }
.tameru-bar::before { content: ""; position: absolute; inset: 0; z-index: -1; border-radius: inherit; background: var(--dsw-specific-menu, Canvas); backdrop-filter: var(--dsw-menu-backdrop-filter); pointer-events: none; }
.tameru-id { flex: 1; min-width: 0; display: flex; align-items: center; gap: 10px; }
.tameru-star { flex: none; display: inline-flex; color: var(--t-fg3); } .tameru-star.working { color: var(--t-accent); animation: tameru-pulse 1.1s ease-in-out infinite alternate; } .tameru-star.off { opacity: .45; } .tameru-star.problem { color: var(--t-error); }
@keyframes tameru-pulse { from { opacity: 1; } to { opacity: .35; } }
@media (prefers-reduced-motion: reduce) { .tameru-star.working { animation: none; } }
.tameru-name { flex: none; white-space: nowrap; font-weight: 600; color: var(--t-fg1); cursor: default; }
.tameru-name small { font-size: var(--t-fs-s); line-height: var(--t-lh-s); font-weight: 400; color: var(--t-fg3); margin-left: 4px; }
.tameru-phrase { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; text-align: left; color: var(--t-fg3); padding: 2px 6px; border-radius: 6px; }
button.tameru-phrase:hover { background: var(--t-hover); color: var(--t-fg2); }
.tameru-gauge { flex: none; display: inline-flex; align-items: center; gap: 6px; cursor: default; font-variant-numeric: tabular-nums; }
.tameru-gauge b { font-weight: 500; color: var(--t-fg1); } .tameru-gauge small { font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); }
.tameru-sep { flex: none; width: 1px; height: 16px; background: var(--dsw-alias-border-l2, var(--t-line)); }
.tameru-controls { flex: none; display: flex; align-items: center; gap: 4px; }
.tameru-strength, .tameru-launch, .tameru-ib { flex: none; display: inline-flex; align-items: center; justify-content: center; min-height: 28px; border-radius: 999px; color: var(--t-fg3); }
.tameru-strength { gap: 4px; padding: 0 8px 0 10px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); } .tameru-strength svg { flex: none; }
.tameru-launch { gap: 4px; min-width: 28px; padding: 0 8px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); font-variant-numeric: tabular-nums; }
.tameru-ib { width: 28px; padding: 0; }
.tameru-beta { flex: none; padding: 0 6px; border: 1px solid var(--t-line); border-radius: 999px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg2); cursor: default; }
.tameru-effective { color: var(--t-fg3); font-size: var(--t-fs-s); }
.tameru-strength:hover, .tameru-launch:hover, .tameru-ib:hover:not(:disabled) { color: var(--t-fg2); }
.tameru-strength[aria-expanded="true"], .tameru-launch.on { background: var(--t-hover); color: var(--t-fg1); } .tameru-ib:disabled { cursor: default; }
@container (max-width: 600px) { .tameru-word { display: none; } }
@container (max-width: 500px) { .tameru-figure { display: none; } }
.tameru-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.tameru-card, .tameru-menu { position: fixed; z-index: 1100; display: flex; flex-direction: column; overflow: hidden; border-radius: var(--dsw-radius-lg, 12px); background: var(--dsw-specific-menu, Canvas); backdrop-filter: var(--dsw-menu-backdrop-filter);
  --dsw-elevation-stroke-color: var(--dsw-alias-border-l1); box-shadow: var(--dsw-elevation-prominent); cursor: default; }
.tameru-card { container-type: inline-size; }
.tameru-head { flex: none; display: flex; align-items: center; gap: 4px; padding: 6px 8px; border-bottom: 1px solid var(--t-line); }
.tameru-tabs { display: flex; gap: 4px; }
.tameru-tab { display: inline-flex; align-items: center; gap: 5px; min-height: 28px; min-width: 44px; padding: 0 10px; border-radius: 999px; color: var(--t-fg3); font-variant-numeric: tabular-nums; }
.tameru-tab:hover { color: var(--t-fg2); } .tameru-tab[aria-selected="true"] { background: var(--t-hover); color: var(--t-fg1); }
.tameru-grow { flex: 1; min-width: 0; }
.tameru-body { flex: 1; min-height: 0; display: flex; flex-direction: column; overflow-y: auto; overflow-x: hidden; padding: 8px; }
.tameru-line { margin: 0 8px 8px; color: var(--t-fg3); overflow-wrap: anywhere; } .tameru-line.problem { color: var(--t-error); display: flex; gap: 8px; align-items: flex-start; } .tameru-line.problem svg { flex: none; margin-top: 3px; }
.tameru-line small { display: block; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-row { display: flex; align-items: center; min-height: 32px; margin-bottom: 2px; }
.tameru-rowmain { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; min-height: 32px; padding: 0 8px; border-radius: 8px; text-align: left; align-items: center; }
.tameru-rowmain:hover { background: var(--t-hover); }
.tameru-rowgo { flex: none; display: inline-flex; width: 12px; color: var(--t-fg3); opacity: 0; } .tameru-rowmain:hover .tameru-rowgo, .tameru-rowmain:focus-visible .tameru-rowgo { opacity: 1; }
.tameru-tool { flex: none; max-width: 14ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 500; color: var(--t-fg1); }
.tameru-arg { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 400 var(--t-fs-s)/var(--t-lh-s) var(--t-mono); color: var(--t-fg2); }
.tameru-sizes { flex: none; width: 96px; display: grid; grid-template-columns: 40px 16px 40px; align-items: center; font-variant-numeric: tabular-nums; text-align: right; }
.tameru-sizes .from { font-weight: 400; color: var(--t-fg3); } .tameru-sizes .to { font-weight: 500; color: var(--t-fg1); } .tameru-sizes .arrow { display: inline-flex; justify-content: center; color: var(--t-fg3); }
.tameru-act { flex: none; width: 72px; display: flex; justify-content: flex-end; }
.tameru-act .next { font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); padding-right: 8px; }
.tameru-keep { display: inline-flex; align-items: center; gap: 4px; min-height: 28px; padding: 0 8px; border-radius: 999px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); }
.tameru-keep:hover:not(:disabled) { background: var(--t-hover); color: var(--t-fg2); } .tameru-keep.on { color: var(--t-fg1); } .tameru-keep:disabled { opacity: .55; cursor: default; }
.tameru-cap { display: flex; align-items: center; margin-bottom: 2px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); }
.tameru-cap span:first-child { flex: 1; } .tameru-cap .cell { flex: none; width: 96px; text-align: right; margin-right: 28px; } .tameru-cap .spacer { flex: none; width: 72px; }
.tameru-divider { margin: 8px 8px 4px; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-viewhead { flex: none; display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-bottom: 1px solid var(--t-line); }
.tameru-viewtitle { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 8px; }
.tameru-viewtitle .tool { flex: none; font-weight: 500; color: var(--t-fg1); max-width: 14ch; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tameru-viewtitle .arg { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font: 400 var(--t-fs-s)/var(--t-lh-s) var(--t-mono); color: var(--t-fg2); }
.tameru-viewtitle .ref { flex: none; font-size: var(--t-fs-s); line-height: var(--t-lh-s); font-weight: 400; color: var(--t-fg3); font-variant-numeric: tabular-nums; }
.tameru-seg { flex: none; display: inline-flex; border-radius: 999px; background: var(--t-hover); padding: 2px; }
.tameru-seg button { min-height: 24px; padding: 0 10px; border-radius: 999px; font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); } .tameru-seg button[aria-pressed="true"] { background: var(--dsw-specific-menu, Canvas); color: var(--t-fg1); box-shadow: 0 0 0 1px var(--t-line); }
.tameru-pre { flex: 1; min-height: 0; margin: 0; overflow: auto; padding: 8px; border-radius: 8px; background: var(--t-hover); color: var(--t-fg1); font: 400 var(--t-fs-s)/var(--t-lh-s) var(--t-mono); font-variant-ligatures: none; tab-size: 4; white-space: pre-wrap; overflow-wrap: anywhere; max-width: 100%; }
.tameru-more { align-self: flex-start; margin-top: 6px; min-height: 28px; padding: 0 10px !important; border-radius: 999px; color: var(--t-fg2); font-size: var(--t-fs-s); line-height: var(--t-lh-s); } .tameru-more:hover { background: var(--t-hover); color: var(--t-fg1); }
.tameru-pin { display: flex; align-items: flex-start; gap: 4px; min-height: 32px; padding-left: 8px; border-radius: 8px; } .tameru-pin:hover { background: var(--t-hover); }
.tameru-pin span { flex: 1; min-width: 0; padding: 4px 0; color: var(--t-fg1); overflow-wrap: anywhere; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.tameru-pin .tameru-ib:hover { color: var(--t-error); }
.tameru-add { display: flex; align-items: center; gap: 4px; margin-top: 6px; position: relative; }
.tameru-add input { flex: 1; min-width: 0; font: inherit; color: var(--t-fg1); background: var(--t-hover); border: 0; border-radius: 999px; min-height: 28px; padding: 0 12px; } .tameru-add input::placeholder { color: var(--t-fg3); }
.tameru-count { position: absolute; right: 40px; font-size: var(--t-fs-s); color: var(--t-fg3); font-variant-numeric: tabular-nums; } .tameru-count.problem { color: var(--t-error); }
.tameru-undo { display: flex; align-items: center; gap: 4px; margin: 4px 8px; color: var(--t-fg3); }
.tameru-undo button { text-decoration: underline; text-underline-offset: 2px; padding: 2px 6px; min-height: 24px; border-radius: 6px; } .tameru-undo button:hover { color: var(--t-fg1); }
.tameru-menu { display: block; padding: 0; overflow-y: auto; container-type: inline-size; }
.tameru-panelhead { padding: 10px 12px 8px; border-bottom: 1px solid var(--t-line); }
.tameru-paneltitle { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--t-fg1); font-weight: 600; }
.tameru-paneltitle small { font-size: var(--t-fs-s); line-height: var(--t-lh-s); font-weight: 400; color: var(--t-fg3); }
.tameru-paneleffective { margin-top: 3px; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); overflow-wrap: anywhere; }
.tameru-presets { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 6px; padding: 8px; }
.tameru-preset { display: flex; flex-direction: column; align-items: stretch; gap: 2px; min-height: 62px; padding: 7px 9px; border: 1px solid var(--t-line); border-radius: 10px; text-align: left; color: var(--t-fg2); }
.tameru-preset:hover { background: var(--t-hover); color: var(--t-fg1); }
.tameru-preset[aria-pressed="true"] { border-color: var(--t-accent); background: var(--t-hover); color: var(--t-fg1); }
.tameru-presettop { display: flex; align-items: center; justify-content: space-between; gap: 6px; color: var(--t-fg1); font-weight: 500; }
.tameru-presettop small { color: var(--t-fg3); font-size: var(--t-fs-s); font-weight: 400; font-variant-numeric: tabular-nums; }
.tameru-presetline { color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-meter { display: inline-flex; align-items: flex-end; gap: 2px; width: 15px; height: 10px; color: var(--t-fg3); }
.tameru-meter i { width: 3px; border-radius: 2px; background: color-mix(in srgb, currentColor 28%, transparent); }
.tameru-meter i:nth-child(1) { height: 4px; } .tameru-meter i:nth-child(2) { height: 7px; } .tameru-meter i:nth-child(3) { height: 10px; }
.tameru-meter .on, .tameru-strength .tameru-meter { color: var(--t-fg2); }
.tameru-meter .on { background: currentColor; }
.tameru-custom { margin: 0 8px 8px; border: 1px solid var(--t-line); border-radius: 10px; overflow: hidden; }
.tameru-customhead { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 38px; padding: 5px 9px; text-align: left; color: var(--t-fg1); }
.tameru-customhead:hover { background: var(--t-hover); }
.tameru-customhead .label { flex: 1; min-width: 0; font-weight: 500; }
.tameru-customhead .hint { display: block; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); font-weight: 400; }
.tameru-customhead .chev { flex: none; display: inline-flex; transition: transform .15s ease; } .tameru-customhead .chev.open { transform: rotate(180deg); }
.tameru-active { flex: none; padding: 0 6px; border-radius: 999px; background: var(--t-hover); color: var(--t-fg2); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-custombody { border-top: 1px solid var(--t-line); padding-top: 6px; }
.tameru-scope { margin: 4px 10px 8px; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-settings { padding-top: 2px; }
.tameru-settings.compact .tameru-setting { margin-bottom: 8px; }
.tameru-settings.compact .tameru-setting .line { display: none; }
.tameru-setting { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px 12px; margin: 0 8px 12px; }
.tameru-setting .text { min-width: 0; display: flex; align-items: baseline; flex-wrap: wrap; gap: 0 6px; } .tameru-setting .name { color: var(--t-fg1); font-weight: 500; }
.tameru-setting .line { font-size: var(--t-fs-s); line-height: var(--t-lh-s); color: var(--t-fg3); overflow-wrap: anywhere; }
.tameru-choice { flex: none; display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px; max-width: 250px; }
.tameru-choice button { min-height: 26px; padding: 0 9px; border: 1px solid var(--t-line); border-radius: 999px; color: var(--t-fg3); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-choice button:hover:not(:disabled) { color: var(--t-fg1); } .tameru-choice button[aria-pressed="true"] { border-color: var(--t-accent); color: var(--t-fg1); background: var(--t-hover); }
.tameru-choice button:disabled { opacity: .45; cursor: default; }
.tameru-choice.policies { width: 220px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.tameru-choice.policies button { font-family: var(--t-mono); }
.tameru-gatepair { display: flex; align-items: center; gap: 7px; width: 220px; }
.tameru-gatepair input[type="range"] { flex: 1; min-width: 0; accent-color: var(--t-accent); }
.tameru-gateinput { width: 66px; min-height: 28px; border: 1px solid var(--t-line); border-radius: 8px; padding: 0 7px; font: inherit; color: var(--t-fg1); background: transparent; font-variant-numeric: tabular-nums; }
.tameru-settings input[type="checkbox"] { width: 16px; height: 16px; accent-color: var(--t-accent); }
.tameru-actions { display: flex; align-items: center; gap: 8px; margin: 2px 8px 8px; }
.tameru-action { min-height: 28px; padding: 0 11px; border: 1px solid var(--t-line); border-radius: 999px; color: var(--t-fg2); font-size: var(--t-fs-s); line-height: var(--t-lh-s); }
.tameru-action:hover:not(:disabled) { color: var(--t-fg1); background: var(--t-hover); } .tameru-action.primary { border-color: var(--t-accent); background: var(--t-accent); color: white; }
.tameru-action.primary:disabled { border-color: var(--t-line); background: transparent; color: var(--t-fg3); }
.tameru-action:disabled { opacity: .55; cursor: default; }
@container (max-width: 340px) {
  .tameru-presets { grid-template-columns: 1fr; }
  .tameru-setting { grid-template-columns: 1fr; }
  .tameru-choice { justify-content: flex-start; max-width: none; }
  .tameru-choice.policies, .tameru-gatepair { width: 100%; }
}
`

function installStyle(): () => void {
  const element = document.createElement('style')
  element.setAttribute('data-tameru', '')
  element.textContent = STYLE
  document.head.appendChild(element)
  return () => element.remove()
}

async function call(endpoint: string, payload: Json, signal?: AbortSignal): Promise<Json> {
  const response = await fetch(ROUTE, { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ endpoint, payload }), ...(signal ? { signal } : {}) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as Json
}

/** Which side of the viewer was last chosen: remembered for the session, so a reader of originals reaches them in one click. */
let lastSide: 'shown' | 'original' = 'shown'

function IconButton(props: { icon: any; label: string; tip?: string; id?: string; disabled?: boolean; onClick: (e: any) => void }) {
  return h(Tip, { label: props.tip ?? props.label },
    h('button', { type: 'button', id: props.id, className: 'tameru-ib', 'aria-label': props.label, disabled: props.disabled, onClick: props.onClick }, h(Icon, { name: props.icon })))
}

/** The one Keep control: lock plus word, and the same in the row and the viewer. */
function KeepButton({ item, t, act, disabled = false }: { item: Json; t: Copy; act: (op: string, ref: number) => void; disabled?: boolean }) {
  const kept = item.state === 'kept' || item.state === 'restored'
  const button = h('button', { type: 'button', className: `tameru-keep${kept ? ' on' : ''}`, 'aria-label': kept ? `${t.kept}: ${t.releaseTip}` : `${t.keep} ${item.tool}`, disabled, onClick: () => act(kept ? 'unkeep' : 'keep', item.ref) },
    h(Drawn, { name: kept ? 'lockFilled' : 'lock' }), kept ? t.kept : t.keep)
  return kept ? h(Tip, { label: t.releaseTip }, button) : button
}

function Sizes({ item, t }: { item: Json; t: Copy }) {
  const cells = sizeCells(item)
  const group = h('span', { className: 'tameru-sizes' },
    h('span', { className: 'from' }, cells.from),
    h('span', { className: 'arrow' }, cells.held ? null : h(Drawn, { name: 'arrow' })),
    h('span', { className: 'to' }, cells.to))
  return item.cutByHarness ? h(Tip, { label: t.trimmed }, group) : group
}

function Row({ item, t, act, busy, open }: { item: Json; t: Copy; act: (op: string, ref: number) => void; busy?: boolean; open: () => void }) {
  return h('div', { className: 'tameru-row' },
    h('button', { type: 'button', className: 'tameru-rowmain', onClick: open },
      h('span', { className: 'tameru-tool' }, item.tool || '—'),
      item.label ? h('span', { className: 'tameru-arg', title: item.label }, item.label) : h('span', { className: 'tameru-arg' }),
      h(Sizes, { item, t }),
      h('span', { className: 'tameru-rowgo', 'aria-hidden': true }, h(Icon, { name: 'right', size: 12 }))),
    h('span', { className: 'tameru-act' },
      item.queued ? h(Tip, { label: t.waitingTip }, h('span', { className: 'next' }, t.nextStep)) : h(KeepButton, { item, t, act, disabled: busy })))
}

function Viewer({ item, sessionId, t, act, busy, notice, problem, onBack, onClose }: { item: Json; sessionId: string; t: Copy; act: (op: string, ref: number) => void; busy?: boolean; notice: string; problem: any; onBack: () => void; onClose: () => void }) {
  const [side, setSide] = useState<'shown' | 'original'>(lastSide)
  const [pages, setPages] = useState<Json[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const requestRef = useRef(0)
  const fetchPage = useCallback((offset: number, replace: boolean) => {
    const id = ++requestRef.current
    setLoading(true)
    if (replace) { setPages([]); setError('') }
    return call('view', { sessionId, ref: item.ref, which: side, offset }).then(
      r => {
        if (requestRef.current !== id) return
        if (r.ok) { setError(''); setPages(replace ? [r] : previous => [...previous, r]) }
        else { if (replace) setPages([]); setError(r.error) }
        setLoading(false)
      },
      () => {
        if (requestRef.current !== id) return
        if (replace) setPages([])
        setError(t.unreachable)
        setLoading(false)
      },
    )
  }, [sessionId, item.ref, side, t.unreachable])
  useEffect(() => { void fetchPage(0, true) }, [fetchPage, item.state])
  useEffect(() => () => { requestRef.current += 1 }, [])
  useEffect(() => { document.getElementById('tameru-back')?.focus() }, [])
  const choose = (next: 'shown' | 'original') => {
    lastSide = next
    if (next === side) return
    requestRef.current += 1
    setPages([])
    setError('')
    setLoading(true)
    setSide(next)
  }
  const last = pages[pages.length - 1]
  const text = pages.map(page => page.text).join('')
  return h(Fragment, null,
    h('div', { className: 'tameru-viewhead' },
      h(IconButton, { icon: 'left', label: t.back, id: 'tameru-back', onClick: onBack }),
      h('span', { className: 'tameru-viewtitle' }, h('span', { className: 'tool' }, item.tool || '—'), item.label ? h('span', { className: 'arg', title: item.label }, item.label) : null, h('span', { className: 'ref' }, `#${item.ref}`)),
      h('div', { className: 'tameru-seg', role: 'group', 'aria-label': t.aiSees },
        h('button', { type: 'button', 'aria-pressed': side === 'shown', onClick: () => choose('shown') }, t.aiSees),
        h('button', { type: 'button', 'aria-pressed': side === 'original', onClick: () => choose('original') }, t.original)),
      item.queued ? null : h(KeepButton, { item, t, act, disabled: busy }),
      h(IconButton, { icon: 'close', label: t.close, onClick: onClose })),
    h('div', { className: 'tameru-body' },
      problem,
      notice ? h('div', { className: 'tameru-line', role: 'status' }, notice) : null,
      error ? h('div', { className: 'tameru-line problem' }, h(Icon, { name: 'warn', size: 13 }), error)
        : h('pre', { className: 'tameru-pre', tabIndex: 0, 'aria-label': `${side === 'shown' ? t.aiSees : t.original}: ${item.tool} #${item.ref}` }, loading && !text ? t.loading : text),
      last && last.end < last.total ? h('button', { type: 'button', className: 'tameru-more', disabled: loading, onClick: () => void fetchPage(last.end, false) }, t.loadMore) : null))
}

function Pins({ state, sessionId, refresh, t, onProblem }: { state: Json; sessionId: string; refresh: () => Promise<void>; t: Copy; onProblem: (raw: string) => void }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [removed, setRemoved] = useState<{ text: string; position: number } | null>(null)
  const undoTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pins = pinsOf(state)
  const limits = (state.limits ?? {}) as Json
  const limit: number | undefined = typeof limits.pins === 'number' ? limits.pins : undefined
  const max: number | undefined = typeof limits.pinChars === 'number' ? limits.pinChars : undefined
  const full = limit !== undefined && pins.length >= limit
  const add = async (value: string) => {
    if (!value.trim() || busy) return false
    setBusy(true)
    const r = await call('pin', { sessionId, text: value }).catch(() => ({ ok: false, error: t.unreachable }))
    setBusy(false)
    if (r.ok) { void refresh(); return true }
    onProblem(String(r.error))
    return false
  }
  const restore = async (value: { text: string; position: number }) => {
    if (busy) return
    setBusy(true)
    const r = await call('restore-pin', { sessionId, text: value.text, position: value.position }).catch(() => ({ ok: false, error: t.unreachable }))
    if (r.ok) await refresh()
    else onProblem(String(r.error))
    setBusy(false)
  }
  const chars = pinChars(text)
  const over = max !== undefined && chars > max
  const submit = async () => { if (!over && await add(text)) { setText(''); document.getElementById('tameru-pin-input')?.focus() } }

  // removing goes by position, so it stays locked until the renumbered list is on screen
  const remove = async (position: number, value: string) => {
    if (busy) return
    setBusy(true)
    const r = await call('unpin', { sessionId, position }).catch(() => ({ ok: false, error: t.unreachable }))
    if (r.ok) await refresh()
    else onProblem(String(r.error))
    setBusy(false)
    if (!r.ok) return
    setRemoved({ text: value, position })
    clearTimeout(undoTimer.current)
    undoTimer.current = setTimeout(() => setRemoved(null), UNDO_MS)
    document.getElementById('tameru-pin-input')?.focus()
  }
  useEffect(() => { document.getElementById('tameru-pin-input')?.focus(); return () => clearTimeout(undoTimer.current) }, [])
  return h(Fragment, null,
    pins.length === 0 ? h('div', { className: 'tameru-line' }, t.pinsEmpty) : pins.map(({ text: pin, position }) =>
      h('div', { className: 'tameru-pin', key: `${position}:${pin}` }, h('span', { title: pin }, pin), h(IconButton, { icon: 'trash', label: `${t.removed}: ${pin}`, tip: t.removed, disabled: busy,
        // the next pin moves up under the pointer, so the second click of a double-click would land on it
        onClick: e => { if (!(e?.detail > 1)) void remove(position, pin) } }))),
    removed !== null ? h('div', { className: 'tameru-undo', role: 'status' }, t.removed, h('button', { type: 'button', disabled: busy, onClick: () => { const value = removed; setRemoved(null); void restore(value) } }, t.undo)) : null,
    full ? h('div', { className: 'tameru-line' }, t.pinsLimit(pins.length, limit!))
      : h('div', { className: 'tameru-add' },
          h('input', { id: 'tameru-pin-input', type: 'text', value: text, placeholder: t.pinPlaceholder, 'aria-label': t.pinPlaceholder, onChange: (e: any) => setText(e.target.value),
            onKeyDown: (e: any) => { if (e.key === 'Enter' && !isComposingKey(e)) { e.preventDefault(); void submit() } } }),
          max !== undefined && chars >= max * 0.8 ? h('span', { className: over ? 'tameru-count problem' : 'tameru-count' }, `${chars}/${max}`) : null,
          h(IconButton, { icon: 'plus', label: t.pinPlaceholder, disabled: busy || !text.trim() || over, onClick: () => void submit() })),
    h('div', { className: 'tameru-line', style: { margin: '6px 8px 0' } }, t.pinsWarning))
}

function Settings({ state, t, send, compact = false }: { state: Json; t: Copy; send: (patch: Json, revert: () => void) => Promise<void>; compact?: boolean }) {
  const effective = state.effective ?? {}
  const base = {
    shorten: effective.shorten !== false,
    channel: effective.channel === 'beta' ? 'beta' : 'stable',
    policy: typeof effective.policy === 'string' ? effective.policy : 'every-step',
    gate: typeof effective.minConfidence === 'number' ? effective.minConfidence : 0.7,
  }
  const [shorten, setShorten] = useState(base.shorten)
  const [channel, setChannel] = useState(base.channel)
  const [policy, setPolicy] = useState(base.policy)
  const [gateText, setGateText] = useState(String(base.gate))
  const [busy, setBusy] = useState(false)
  const form = useRef<HTMLFormElement | null>(null)
  const baseRef = useRef(base)
  baseRef.current = base
  const sync = (next: typeof base) => {
    setShorten(next.shorten)
    setChannel(next.channel)
    setPolicy(next.policy)
    setGateText(String(next.gate))
  }
  const baseKey = [base.shorten, base.channel, base.policy, base.gate].join('|')
  const previousBaseKey = useRef(baseKey)
  useEffect(() => {
    if (previousBaseKey.current === baseKey) return
    previousBaseKey.current = baseKey
    sync(base)
  }, [baseKey, base.shorten, base.channel, base.policy, base.gate])
  const gate = Number(gateText)
  const valid = gateText.trim() !== '' && Number.isFinite(gate) && gate >= 0 && gate <= 1
  const storedGate = typeof state.settings?.values?.minConfidence === 'number' ? state.settings.values.minConfidence : undefined
  const pickChannel = (nextChannel: string) => {
    const next = switchChannel({ shorten, channel, policy, gate: valid ? gate : Number.NaN }, nextChannel, base, storedGate)
    setChannel(next.channel)
    setPolicy(next.policy)
    if (valid && Math.abs(next.gate - gate) > 1e-9) setGateText(String(next.gate))
  }
  const patch = valid ? settingsPatch(base, { shorten, channel, policy, gate }) : {}
  const changed = Object.keys(patch).length > 0
  const finish = () => setBusy(false)
  const focusSavedControl = () => setTimeout(() => form.current?.querySelector<HTMLElement>('.tameru-gateinput')?.focus())
  const apply = (event?: any) => {
    event?.preventDefault?.()
    if (!valid || !changed || busy) return
    let failed = false
    setBusy(true)
    void send(patch, () => { failed = true }).then(() => { finish(); if (!failed) focusSavedControl() }, finish)
  }
  const reset = () => {
    if (busy) return
    let failed = false
    setBusy(true)
    void send({ shorten: null, channel: null, policy: null, minConfidence: null }, () => { failed = true }).then(() => { finish(); if (!failed) { sync(baseRef.current); focusSavedControl() } }, finish)
  }
  const choice = (values: string[], current: string, pick: (value: string) => void, label: string, policies = false, disabled: (value: string) => boolean = () => false) =>
    h('span', { className: `tameru-choice${policies ? ' policies' : ''}`, role: 'group', 'aria-label': label },
      values.map(value => h('button', { key: value, type: 'button', 'aria-pressed': current === value, disabled: disabled(value), title: disabled(value) ? t.settings.policyBetaOnly : undefined, onClick: () => pick(value) }, value)))
  const row = (name: string, line: string, control: any) =>
    h('div', { className: 'tameru-setting' }, h('span', { className: 'text' }, h('span', { className: 'name' }, name), h('span', { className: 'line' }, line)), control)

  return h('form', { ref: form, className: `tameru-settings${compact ? ' compact' : ''}`, onSubmit: apply },
    compact ? null : h('div', { className: 'tameru-line' }, t.settings.intro),
    row(t.settings.shortening, t.settings.shorteningLine,
      h('input', { type: 'checkbox', checked: shorten, 'aria-label': t.settings.shortening, onChange: (e: any) => setShorten(!!e.target.checked) })),
    row(t.settings.channel, t.settings.channelLine, choice(['stable', 'beta'], channel, pickChannel, t.settings.channel)),
    row(t.settings.policy, t.settings.policyLine, choice(['every-step', 'at-trigger', 'hybrid', 'plan'], policy, setPolicy, t.settings.policy, true, value => channel === 'stable' && value !== 'every-step')),
    row(t.settings.gate, t.settings.gateLine,
      h('span', { className: 'tameru-gatepair' },
        h('input', { type: 'range', min: 0, max: 1, step: 0.01, value: Number.isFinite(gate) ? gate : 0, 'aria-label': t.settings.gateSlider, onChange: (e: any) => setGateText(e.target.value) }),
        h('input', { className: 'tameru-gateinput', type: 'number', min: 0, max: 1, step: 'any', value: gateText, 'aria-label': t.settings.gate, onChange: (e: any) => setGateText(e.target.value) }))),
    !valid ? h('div', { className: 'tameru-line problem', role: 'alert' }, h(Icon, { name: 'warn', size: 13 }), t.settings.invalid) : null,
    h('div', { className: 'tameru-actions' },
      h('button', { type: 'submit', className: 'tameru-action primary', disabled: busy || !valid || !changed }, t.settings.apply),
      h('button', { type: 'button', className: 'tameru-action', disabled: busy, onClick: reset }, t.settings.reset)),
    compact ? null : h('div', { className: 'tameru-line' }, h('small', null, t.settings.resetLine)),
    compact ? null : h('div', { className: 'tameru-line tameru-effective' }, t.effectiveLine(effective)))
}

function StrengthMeter({ id }: { id: StrengthId | 'custom' }) {
  const filled = id === 'less' ? 1 : id === 'normal' ? 2 : id === 'more' ? 3 : 0
  return h('span', { className: 'tameru-meter', 'aria-hidden': true }, [1, 2, 3].map(n => h('i', { key: n, className: n <= filled ? 'on' : '' })))
}

function StrengthMenu({ current, t, onPick, state, send, problem }: { current: StrengthId | 'custom'; t: Copy; onPick: (id: StrengthId) => void; state: Json; send: (patch: Json, revert: () => void) => Promise<void>; problem?: any }) {
  const [open, setOpen] = useState(false)
  const [customOpen, setCustomOpen] = useState(current === 'custom')
  const button = useRef<HTMLButtonElement | null>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  const effective = state?.effective ?? {}
  const anchored = useAnchor(open, button, MENU_WIDTH, 6, true)
  const close = useCallback(() => setOpen(false), [])
  useDismiss(open, [button, menu], close)
  useEffect(() => { if (open) setCustomOpen(current === 'custom') }, [open])
  useEffect(() => {
    if (!open || !anchored) return
    if (menu.current) menu.current.scrollTop = 0
    const target = current === 'custom' ? menu.current?.querySelector<HTMLElement>('.tameru-customhead') : menu.current?.querySelector<HTMLElement>(`.tameru-preset[data-id="${current}"]`)
    target?.focus()
  }, [open, !!anchored])
  const ids: StrengthId[] = ['off', 'less', 'normal', 'more']
  const onPanelKey = (e: any) => {
    if (e.key === 'Escape' && !isComposingKey(e)) { e.preventDefault(); setOpen(false); button.current?.focus(); return }
    const preset = document.activeElement instanceof HTMLElement && document.activeElement.classList.contains('tameru-preset')
    if (preset && ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      const items = [...(menu.current?.querySelectorAll<HTMLElement>('.tameru-preset') ?? [])]
      const at = items.indexOf(document.activeElement as HTMLElement)
      const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0
      const next = delta !== 0 ? items[(at + delta + items.length) % items.length] : e.key === 'Home' ? items[0] : items[items.length - 1]
      if (next) { e.preventDefault(); next.focus() }
      return
    }
    if (e.key !== 'Tab') return
    const items = focusables(menu.current)
    if (items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }
  const choose = (id: StrengthId) => { setOpen(false); button.current?.focus(); if (id !== current) onPick(id) }
  const meta = (id: StrengthId) => id === 'off' ? '—' : id === 'less' ? '0.85' : id === 'normal' ? '0.70' : '0.55'
  const presetGrid = h('div', { key: 'presets', className: 'tameru-presets', role: 'group', 'aria-label': t.strengthLabel },
    ids.map(id => h('button', { key: id, type: 'button', 'data-id': id, className: 'tameru-preset', 'aria-pressed': current === id, onClick: () => choose(id) },
      h('span', { className: 'tameru-presettop' }, h('span', null, h(StrengthMeter, { id }), ' ', t.strengths[id].name), h('small', null, meta(id))),
      h('span', { className: 'tameru-presetline' }, t.strengths[id].line))))
  const customSection = h('section', { key: 'custom', className: 'tameru-custom' },
    h('button', { type: 'button', className: 'tameru-customhead', 'aria-expanded': customOpen, 'aria-controls': 'tameru-custom-editor', onClick: () => setCustomOpen(value => !value) },
      h(Icon, { name: 'settings', size: 14 }),
      h('span', { className: 'label' }, t.customize, h('span', { className: 'hint' }, current === 'custom' ? t.strengths.custom.line : t.customizeLine)),
      current === 'custom' ? h('span', { className: 'tameru-active' }, t.active) : null,
      h('span', { className: `chev${customOpen ? ' open' : ''}` }, h(Icon, { name: 'down', size: 12 }))),
    customOpen ? h('div', { id: 'tameru-custom-editor', className: 'tameru-custombody' }, h(Settings, { state, t, send, compact: true })) : null)
  return h(Fragment, null,
    h('button', { ref: button, id: 'tameru-strength', type: 'button', className: `tameru-strength${current === 'custom' ? ' custom' : ''}`, 'aria-haspopup': 'dialog', 'aria-expanded': open, 'aria-label': `${t.strengthLabel}: ${t.strengths[current].name}`,
      onClick: () => setOpen(value => !value), onKeyDown: (e: any) => { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setOpen(true) } } },
      current === 'custom' ? h(Icon, { name: 'settings', size: 12 }) : h(StrengthMeter, { id: current }), h('span', null, t.strengths[current].name), h(Icon, { name: 'down', size: 12 })),
    open && anchored ? createPortal(
      h('div', { ref: menu, className: 'tameru-menu', role: 'dialog', 'aria-modal': 'false', 'aria-label': t.strengthLabel, onKeyDown: onPanelKey, style: { left: anchored.left, bottom: anchored.bottom, width: anchored.width, maxHeight: anchored.maxHeight || undefined } },
        problem,
        h('div', { className: 'tameru-panelhead' },
          h('div', { className: 'tameru-paneltitle' }, h('span', null, t.strengthLabel), h('small', null, t.strengths[current].name)),
          effective.policy ? h('div', { className: 'tameru-paneleffective' }, t.effectiveLine(effective)) : null),
        current === 'custom' ? customSection : presetGrid,
        current === 'custom' ? presetGrid : customSection,
        h('div', { className: 'tameru-scope' }, t.scopeAll)),
      document.body) : null)
}

function Bar(props: Json) {
  const t = copy()
  const sessionId: string | undefined = props.sessionId
  const useProjection: ((name: string) => any) | undefined = props.useProjection
  const pressure = useProjection?.('contextPressure')
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<TabId>(readTab)
  const [viewing, setViewing] = useState<number | null>(null)
  const [stored, setState] = useState<Json | null>(null)
  const state = stored && stored.sessionKey === sessionId ? stored : null
  const [failed, setFailed] = useState(false)
  const [notice, setNotice] = useState('')
  const [problem, setProblem] = useState<{ kind: string; raw: string } | null>(null)
  const [chosen, setChosen] = useState<Json>({})
  const current = useRef<string | undefined>(sessionId)
  const loading = useRef<Promise<void> | undefined>(undefined)
  const loadingFor = useRef<string | undefined>(undefined)
  const barRef = useRef<HTMLDivElement | null>(null)
  const cardRef = useRef<HTMLDivElement | null>(null)
  current.current = sessionId

  // a different chat is a different state: nothing of the last one is shown for it
  useEffect(() => { setState(null); setFailed(false); setNotice(''); setProblem(null); setViewing(null); setOpen(false); setChosen({}) }, [sessionId])

  const load = useCallback(async (signal?: AbortSignal, force = false) => {
    const asked = current.current
    if (!asked) return
    if (loading.current && loadingFor.current === asked) {
      if (!force) return
      await loading.current // a change made while a refresh was running: wait for it, then fetch again so the answer is newer than the change
    }
    loadingFor.current = asked
    const run = (async () => {
      try {
        const next = await call('state', { sessionId: asked }, signal)
        // the answer is kept with the chat it is for, so a chat switch can never show another chat's numbers
        if (current.current === asked) { setState({ ...next, sessionKey: asked }); setFailed(false) }
      } catch (error: any) {
        if (error?.name !== 'AbortError' && current.current === asked) setFailed(true)
      }
    })()
    loading.current = run
    await run
    if (loading.current === run) { loading.current = undefined; loadingFor.current = undefined }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    const timer = setInterval(() => { if (typeof document === 'undefined' || !document.hidden) void load(controller.signal) }, open ? POLL_OPEN_MS : POLL_CLOSED_MS)
    const onVisible = () => { if (!document.hidden) void load(controller.signal) }
    document.addEventListener?.('visibilitychange', onVisible)
    return () => { controller.abort(); clearInterval(timer); document.removeEventListener?.('visibilitychange', onVisible); loading.current = undefined; loadingFor.current = undefined }
  }, [load, open, sessionId])

  // a problem clears on the next success of the same kind, or ten seconds after the person has had the card open to see it
  useEffect(() => {
    if (!open || !problem) return
    const timer = setTimeout(() => setProblem(null), PROBLEM_SEEN_MS)
    return () => clearTimeout(timer)
  }, [open, problem])

  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [notice])
  const close = useCallback(() => { setOpen(false); setViewing(null); setNotice('') }, [])
  useDismiss(open, [cardRef, barRef], close)
  const anchored = useAnchor(open, barRef, CARD_WIDTH)
  const opened = useRef(false)
  useEffect(() => {
    if (open && anchored && !opened.current) { opened.current = true; document.getElementById(`tameru-tab-${tab}`)?.focus() }
    if (!open) opened.current = false
  }, [open, !!anchored])

  const launch = (next: TabId) => {
    if (open && tab === next && viewing === null) { close(); return }
    setTab(next); writeTab(next); setViewing(null); setNotice(''); setOpen(true)
  }
  const goBack = (id: string) => { close(); setTimeout(() => (document.getElementById(id) ?? document.getElementById('tameru-strength') ?? document.getElementById('tameru-phrase'))?.focus(), 0) }

  const [pendingHolds, setPendingHolds] = useState<ReadonlySet<string>>(() => new Set())
  const holding = useRef<Set<string>>(new Set())
  const act = async (op: string, ref: number) => {
    const asked = sessionId
    if (!asked) return
    const key = `${asked}:${ref}`
    if (holding.current.has(key)) return
    holding.current.add(key)
    setPendingHolds(previous => { const next = new Set(previous); next.add(key); return next })
    try {
      const r = await call('hold', { sessionId: asked, op, ref }).catch(() => ({ ok: false, error: t.unreachable }))
      if (current.current === asked) {
        if (r.ok) { setProblem(previous => (previous?.kind === 'hold' ? null : previous)); setNotice(op === 'unkeep' ? t.releaseConfirm : t.keepConfirm) }
        else { setNotice(''); setProblem({ kind: 'hold', raw: String(r.error) }) }
        await load(undefined, true)
      }
    } finally {
      holding.current.delete(key)
      setPendingHolds(previous => {
        if (!previous.has(key)) return previous
        const next = new Set(previous)
        next.delete(key)
        return next
      })
    }
  }
  const send = async (patch: Json, revert: () => void) => {
    const r = await call('settings', { patch }).catch(() => ({ ok: false, error: t.unreachable }))
    if (r.ok) setProblem(previous => (previous?.kind === 'settings' ? null : previous))
    else { setProblem({ kind: 'settings', raw: String(r.error) }); revert() }
    await load(undefined, true)
    setChosen({})
  }
  const pick = (id: StrengthId) => { setChosen({ strength: id }); void send(strengthPatch(id), () => setChosen({})) }

  const live = state?.live === true
  // the label comes from the host's resolved `effective` object only; without one there is no strength to show
  const resolved = live ? strengthOf(state!.effective) : null
  const strength: StrengthId | 'custom' | null = resolved === null ? null : (chosen.strength ?? resolved)
  const beta = live && isBeta(state!.effective)
  const status = statusOf(state, failed, problem !== null)
  const phrase = t.status(status)
  const gauge = gaugeOf(pressure, state)
  const { shortened, kept } = groupsOf(state)
  const pinCount = live ? pinsOf(state).length : 0
  const viewed = viewing === null ? undefined : [...shortened, ...kept].find(item => item.ref === viewing)
  const tabs: TabId[] = ['results', 'pins', 'settings']
  const banners = problemBanners(status, state, problem)
  const renderBanner = (banner: ProblemBanner) =>
    h('div', { key: banner.key, className: 'tameru-line problem' }, h(Icon, { name: 'warn', size: 13 }), h('span', null,
      banner.key === 'notRunning' ? t.problems.notRunning : banner.key === 'notRunningRetrying' ? t.problems.notRunningRetrying : banner.key === 'notConnected' ? t.problems.notConnected : t.problems.problem,
      banner.key === 'problem' ? h('small', null, `${t.problems.details} ${banner.detail}`) : null))
  const problemLine = banners.length > 0 ? h(Fragment, null, banners.map(renderBanner)) : null
  const settingsProblem = live && problem?.kind === 'settings' ? renderBanner({ key: 'problem', detail: problem.raw }) : null
  const canOpen = live || problemLine !== null

  const isHolding = (ref: number) => !!sessionId && pendingHolds.has(`${sessionId}:${ref}`)
  const results = !live ? null : (shortened.length === 0 && kept.length === 0)
    ? h('div', { className: 'tameru-line' }, state!.gauge ? t.empty[emptyReasonKey(state!.chat?.lastSkip, state!.gauge.tokens < state!.gauge.startsAt)] : t.gaugeReason(state!.gaugeUnavailable))
    : h(Fragment, null,
        shortened.length > 0 ? h('div', { className: 'tameru-cap' }, h('span', null), h('span', { className: 'cell' }, t.characters), h('span', { className: 'spacer' })) : null,
        [...shortened].reverse().map(item => h(Row, { key: item.ref, item, t, act, busy: isHolding(item.ref), open: () => setViewing(item.ref) })),
        kept.length > 0 ? h('div', { className: 'tameru-divider' }, t.keptDivider(kept.length)) : null,
        [...kept].reverse().map(item => h(Row, { key: item.ref, item, t, act, busy: isHolding(item.ref), open: () => setViewing(item.ref) })))

  const onCardKey = (e: any) => {
    if (e.key === 'Escape' && !isComposingKey(e)) { setTimeout(() => (document.getElementById(`tameru-launch-${tab}`) ?? document.getElementById('tameru-strength') ?? document.getElementById('tameru-phrase'))?.focus(), 0); return }
    if (e.key !== 'Tab') return
    const items = focusables(cardRef.current)
    const edge = e.shiftKey ? items[0] : items[items.length - 1]
    if (items.length === 0 || document.activeElement === edge) { e.preventDefault(); goBack(`tameru-launch-${tab}`) }
  }

  const card = open && anchored ? createPortal(
    h('div', { ref: cardRef, id: 'tameru-card', className: 'tameru-card', role: 'dialog', 'aria-modal': 'false', 'aria-label': t.card, onKeyDown: onCardKey,
      style: { left: anchored.left, bottom: anchored.bottom, width: anchored.width, height: Math.min(CARD_HEIGHT, anchored.maxHeight || CARD_HEIGHT) } },
      viewed ? h(Viewer, { item: viewed, sessionId: sessionId!, t, act, busy: isHolding(viewed.ref), notice, problem: problemLine, onBack: () => setViewing(null), onClose: close })
        : h(Fragment, null,
            h('div', { className: 'tameru-head' },
              h('div', { className: 'tameru-tabs', role: 'tablist', 'aria-label': t.tabsLabel },
                tabs.map(id => {
                  const count = id === 'pins' ? pinCount : id === 'results' ? shortened.length : null
                  const word = id === 'pins' ? t.tabPins : id === 'settings' ? t.tabSettings : t.tabShortened
                  const icon = id === 'pins' ? 'pin' as const : id === 'settings' ? 'settings' as const : 'list' as const
                  return h('button', { key: id, type: 'button', id: `tameru-tab-${id}`, role: 'tab', className: 'tameru-tab', 'aria-selected': tab === id, 'aria-controls': 'tameru-tabpanel', tabIndex: tab === id ? 0 : -1,
                    onKeyDown: (e: any) => {
                      const delta = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0
                      const next = delta !== 0 ? tabs[(tabs.indexOf(id) + delta + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : undefined
                      if (next) { e.preventDefault(); setTab(next); writeTab(next); document.getElementById(`tameru-tab-${next}`)?.focus() }
                    },
                    onClick: () => { setTab(id); writeTab(id) } }, h(Icon, { name: icon }), h('span', null, word), count === null ? null : h('span', null, String(count)))
                })),
              h('span', { className: 'tameru-grow' }),
              h(IconButton, { icon: 'close', label: t.close, onClick: () => goBack(`tameru-launch-${tab}`) })),
            h('div', { className: 'tameru-body', role: 'tabpanel', id: 'tameru-tabpanel', 'aria-labelledby': `tameru-tab-${tab}` },
              !state ? (problemLine ?? h('div', { className: 'tameru-line' }, t.loading)) : h(Fragment, null,
                problemLine,
                tab === 'settings'
                  ? (live && state!.effective ? h(Settings, { state, t, send }) : null)
                  : tab === 'pins' && live ? h(Pins, { state, sessionId: sessionId!, refresh: () => load(undefined, true), t, onProblem: raw => setProblem({ kind: 'pins', raw }) })
                    : h(Fragment, null, notice ? h('div', { className: 'tameru-line', role: 'status' }, notice) : null, results,
                        live && state!.effective ? h('div', { className: 'tameru-line tameru-effective' }, t.effectiveLine(state!.effective)) : null))))),
    document.body) : null

  const fullParts = gauge ? t.full(gauge.percent) : null
  const launcherKey = (id: TabId) => (e: any) => {
    if (e.key === 'Tab' && !e.shiftKey && open && cardRef.current && tab === id) { const first = focusables(cardRef.current)[0]; if (first) { e.preventDefault(); first.focus() } }
  }

  return h('div', { className: 'tameru', role: 'region', 'aria-label': t.name },
    h('div', { className: 'tameru-bar', ref: barRef },
      h('div', { className: 'tameru-id' },
        h('span', { className: `tameru-star ${status.tone}`, 'aria-hidden': true }, h(Drawn, { name: 'star' })),
        h(Tip, { label: t.nameTip(state?.version ?? '') }, h('span', { className: 'tameru-name' }, t.name, h('small', { lang: 'ja' }, t.kana))),
        phrase && canOpen
          ? h('button', { type: 'button', id: 'tameru-phrase', className: 'tameru-phrase', 'aria-expanded': open, 'aria-controls': open ? 'tameru-card' : undefined, onClick: () => launch('results'), title: phrase }, h('span', { 'aria-live': 'polite' }, phrase))
          : h('span', { className: 'tameru-phrase', title: phrase || undefined }, phrase ? h('span', { 'aria-live': 'polite' }, phrase) : null)),
      fullParts ? h(Tip, { label: t.gaugeTitle(gauge!.percent, gauge!.starts, gauge!.compacts) },
        h('span', { className: 'tameru-gauge' }, h(Ring, { percent: gauge!.percent, ...(gauge!.starts !== undefined ? { starts: gauge!.starts } : {}) }),
          h('span', { className: 'tameru-figure' }, fullParts.before ? h('small', { className: 'tameru-word' }, `${fullParts.before} `) : null, h('b', null, fullParts.figure), fullParts.after ? h('small', { className: 'tameru-word' }, ` ${fullParts.after}`) : null))) : null,
      live ? h(Fragment, null,
        h('span', { className: 'tameru-sep', 'aria-hidden': true }),
        h('div', { className: 'tameru-controls' },
          beta ? h(Tip, { label: t.betaTip }, h('span', { className: 'tameru-beta' }, t.beta)) : null,
          strength !== null ? h(StrengthMenu, { current: strength, t, onPick: pick, state, send, problem: settingsProblem }) : null,
          h('button', { type: 'button', id: 'tameru-launch-results', className: `tameru-launch${open && tab === 'results' ? ' on' : ''}`, 'aria-expanded': open && tab === 'results', 'aria-controls': open ? 'tameru-card' : undefined, 'aria-label': `${t.tabShortened}, ${shortened.length}`, onKeyDown: launcherKey('results'), onClick: () => launch('results') },
            h(Icon, { name: 'list' }), String(shortened.length)),
          h('button', { type: 'button', id: 'tameru-launch-pins', className: `tameru-launch${open && tab === 'pins' ? ' on' : ''}`, 'aria-expanded': open && tab === 'pins', 'aria-controls': open ? 'tameru-card' : undefined, 'aria-label': `${t.tabPins}, ${pinCount}`, onKeyDown: launcherKey('pins'), onClick: () => launch('pins') },
            h(Icon, { name: 'pin' }), String(pinCount)))) : null),
    card)
}

/** A bar that fails to draw must never take the chat's message box with it: a plain name and a quiet line stand in. */
class Boundary extends Component<{ children?: any }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    const t = copy()
    return h('div', { className: 'tameru' }, h('div', { className: 'tameru-bar' }, h('div', { className: 'tameru-id' },
      h('span', { className: 'tameru-star problem', 'aria-hidden': true }, h(Drawn, { name: 'star' })), h('span', { className: 'tameru-name' }, t.name, h('small', { lang: 'ja' }, t.kana)), h('span', { className: 'tameru-phrase' }, t.status({ key: 'problem', tone: 'problem' })))))
  }
}

function Dock(props: Json) {
  return h(Boundary, null, h(Bar, props))
}

export function apply(ctx: any) {
  ctx.effect(() => installStyle(), 'tameru: styles')
  ctx.effect(
    () =>
      ctx.slots.inject('conversation.input.dock', () =>
        ctx.slots.register({ name: 'conversation.input.dock', id: DOCK_ID, order: 30, inject: (sessionId: string) => ({ sessionId }) }, Dock)),
    'tameru: dock bar',
  )
}
