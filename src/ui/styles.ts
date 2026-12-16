/** Shadow DOM styles of <turnix-call>. Theme with the --turnix-* CSS variables on the element. */
export const STYLE = `
:host { display: block; position: relative; min-height: 360px; height: 560px; color-scheme: dark;
  font: 14px/1.45 var(--turnix-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  --_accent: var(--turnix-accent, #6366f1); --_bg: var(--turnix-bg, #0e0f13); --_fg: var(--turnix-fg, #f4f4f5);
  --_tile: var(--turnix-tile, #1c1e25); --_panel: var(--turnix-panel, #17181e); --_radius: var(--turnix-radius, 14px); --_danger: #e5484d;
  --_line: rgb(255 255 255 / .1); --_soft: rgb(255 255 255 / .08); --_muted: rgb(244 244 245 / .62);
  --_ctl: rgb(255 255 255 / .1); --_ctl-hover: rgb(255 255 255 / .18); --_float: rgb(20 21 27 / .94); --_dialog: #1a1b22;
  --_input: rgb(255 255 255 / .05); --_err-bg: rgb(229 72 77 / .15); --_err: #fecaca; --_warn-bg: rgb(234 179 8 / .12); --_warn: #fde68a; }
:host([theme=light]) { color-scheme: light;
  --_bg: var(--turnix-bg, #f4f5f7); --_fg: var(--turnix-fg, #18181b); --_tile: var(--turnix-tile, #e4e5ea); --_panel: var(--turnix-panel, #ffffff);
  --_line: rgb(0 0 0 / .1); --_soft: rgb(0 0 0 / .05); --_muted: rgb(24 24 27 / .6);
  --_ctl: rgb(0 0 0 / .07); --_ctl-hover: rgb(0 0 0 / .12); --_float: rgb(255 255 255 / .97); --_dialog: #ffffff;
  --_input: #ffffff; --_err-bg: rgb(229 72 77 / .1); --_err: #b91c1c; --_warn-bg: rgb(234 179 8 / .14); --_warn: #854d0e; }
@media (prefers-color-scheme: light) {
  :host([theme=auto]) { color-scheme: light;
    --_bg: var(--turnix-bg, #f4f5f7); --_fg: var(--turnix-fg, #18181b); --_tile: var(--turnix-tile, #e4e5ea); --_panel: var(--turnix-panel, #ffffff);
    --_line: rgb(0 0 0 / .1); --_soft: rgb(0 0 0 / .05); --_muted: rgb(24 24 27 / .6);
    --_ctl: rgb(0 0 0 / .07); --_ctl-hover: rgb(0 0 0 / .12); --_float: rgb(255 255 255 / .97); --_dialog: #ffffff;
    --_input: #ffffff; --_err-bg: rgb(229 72 77 / .1); --_err: #b91c1c; --_warn-bg: rgb(234 179 8 / .14); --_warn: #854d0e; }
}
:host([hidden]) { display: none; }
* { box-sizing: border-box; }
[hidden] { display: none !important; }
button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; }
button:disabled { cursor: default; opacity: .45; }
button:focus-visible, input:focus-visible, select:focus-visible { outline: 2px solid var(--_accent); outline-offset: 2px; }
svg { display: block; flex-shrink: 0; }
.root { position: absolute; inset: 0; display: flex; flex-direction: column; background: var(--_bg); color: var(--_fg);
  border-radius: var(--_radius); overflow: hidden; container-type: size; container-name: call; }
:host(:fullscreen) .root, :host([square]) .root { border-radius: 0; }
.muted { color: var(--_muted); }
.spin { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }

/* ---- buttons ---- */
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; height: 40px; padding: 0 18px; border-radius: 999px;
  font-weight: 600; background: var(--_soft); transition: background .15s, filter .15s; white-space: nowrap; }
.btn:hover:not(:disabled) { background: var(--_ctl-hover); }
.btn.primary { background: var(--_accent); color: #fff; }
.btn.primary:hover:not(:disabled) { filter: brightness(1.1); background: var(--_accent); }
.btn.big { height: 48px; padding: 0 26px; font-size: 15px; }
.btn.small { height: 32px; padding: 0 12px; font-size: 13px; }
.iconbtn { display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 999px; color: var(--_muted); }
.iconbtn:hover { background: var(--_soft); color: var(--_fg); }

/* ---- control buttons (round) ---- */
.ctl { position: relative; display: inline-flex; align-items: center; justify-content: center; width: 48px; height: 48px; border-radius: 999px;
  background: var(--_ctl); transition: background .15s, color .15s; }
.ctl:hover:not(:disabled) { background: var(--_ctl-hover); }
.ctl.off { background: var(--_danger); color: #fff; }
.ctl.off:hover:not(:disabled) { background: #f0676b; }
.ctl.on { background: color-mix(in srgb, var(--_accent) 30%, transparent); color: inherit; }
.ctl.leave { width: 64px; background: var(--_danger); color: #fff; }
.ctl.leave:hover { background: #f0676b; }
.ctl .count { position: absolute; top: -2px; right: -2px; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  background: var(--_accent); color: #fff; font-size: 11px; font-weight: 700; line-height: 18px; text-align: center; }
[data-tip] { position: relative; }
.bar .right [data-tip]:hover::after { left: auto; right: 0; transform: none; }
[data-tip]:hover::after { content: attr(data-tip); position: absolute; bottom: calc(100% + 8px); left: 50%; transform: translateX(-50%);
  padding: 4px 8px; border-radius: 6px; background: #000; color: #fff; font-size: 12px; font-weight: 500; white-space: nowrap; pointer-events: none; z-index: 30; }

/* ---- lobby ---- */
.lobby { flex: 1; min-height: 0; overflow: auto; display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(260px, 1fr); gap: 32px;
  align-items: center; padding: 32px max(24px, 4cqw); }
.preview { position: relative; aspect-ratio: 16 / 9; width: 100%; max-height: calc(100cqh - 64px); border-radius: var(--_radius); overflow: hidden; background: var(--_tile); }
.preview video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1); }
.preview .avatar { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; }
.preview .pname { position: absolute; left: 14px; top: 12px; font-weight: 600; color: #fff; text-shadow: 0 1px 2px rgb(0 0 0 / .6); }
.preview .pbar { position: absolute; left: 0; right: 0; bottom: 14px; display: flex; justify-content: center; gap: 12px; }
.preview .pbar .ctl { background: rgb(0 0 0 / .45); color: #fff; backdrop-filter: blur(6px); }
.preview .pbar .ctl.on { background: var(--_accent); }
.preview .pbar .ctl.off { background: var(--_danger); }
.preview .pbar .ctl:hover:not(:disabled):not(.off) { background: rgb(0 0 0 / .6); }
.meter { position: absolute; left: 14px; bottom: 22px; display: flex; gap: 3px; align-items: flex-end; height: 18px; }
.meter i { width: 4px; border-radius: 2px; background: rgb(255 255 255 / .35); height: 4px; transition: height .08s; }
.meter.live i { background: #4ade80; }
.join { display: flex; flex-direction: column; gap: 14px; max-width: 380px; }
.join h2 { margin: 0; font-size: 24px; font-weight: 650; letter-spacing: -.01em; }
.join p { margin: 0; }
.chip { display: inline-flex; align-items: center; gap: 6px; align-self: flex-start; padding: 3px 10px; border-radius: 999px; background: var(--_soft); font-size: 12px; color: var(--_muted); }
.field { display: flex; flex-direction: column; gap: 6px; }
.field label, .label-sm { font-size: 12px; font-weight: 600; color: var(--_muted); }
input[type=text], select { font: inherit; width: 100%; height: 42px; padding: 0 12px; border-radius: 10px; border: 1px solid var(--_line);
  background: var(--_input); color: inherit; }
select { appearance: auto; }
select option { background: var(--_dialog); color: var(--_fg); }
input::placeholder { color: inherit; opacity: .45; }
.check { display: flex; gap: 10px; align-items: flex-start; font-size: 13px; cursor: pointer; }
.check input { margin-top: 3px; accent-color: var(--_accent); }
.note { font-size: 12px; color: var(--_muted); }
.error { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border-radius: 10px; background: var(--_err-bg); color: var(--_err); font-size: 13px; }
.warn { display: flex; gap: 8px; align-items: flex-start; padding: 10px 12px; border-radius: 10px; background: var(--_warn-bg); color: var(--_warn); font-size: 13px; }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 650; font-size: 15px; }
.brand img { height: 28px; width: auto; max-width: 160px; object-fit: contain; }
.bar .brand { font-size: 13px; gap: 8px; }
.bar .brand img { height: 22px; max-width: 110px; }
.seg { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
.seg button { display: flex; flex-direction: column; align-items: center; gap: 6px; padding: 8px; border-radius: 10px; border: 1px solid var(--_line); font-size: 12.5px; font-weight: 500; }
.seg button[aria-checked=true] { border-color: var(--_accent); box-shadow: inset 0 0 0 1px var(--_accent); }
.seg .swatch { width: 100%; height: 38px; border-radius: 6px; background: linear-gradient(135deg, #64748b, #334155); position: relative; overflow: hidden; }
.seg .swatch::after { content: ""; position: absolute; left: 50%; bottom: -6px; width: 22px; height: 30px; margin-left: -11px; border-radius: 11px 11px 4px 4px; background: #e2e8f0; }
.seg .swatch.blur { background: radial-gradient(circle at 25% 30%, #94a3b8, #475569 70%); filter: saturate(.8); }
.seg .swatch.strong { background: #64748b; }

/* ---- call ---- */
.call { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.body { flex: 1; min-height: 0; display: flex; }
.stagewrap { position: relative; flex: 1; min-width: 0; padding: 12px 12px 0; }
.stage { position: relative; width: 100%; height: 100%; }
.tile { position: absolute; overflow: hidden; border-radius: calc(var(--_radius) - 2px); background: var(--_tile);
  transition: left .25s ease, top .25s ease, width .25s ease, height .25s ease; }
.tile::after { content: ""; position: absolute; inset: 0; border-radius: inherit; pointer-events: none; box-shadow: inset 0 0 0 0 transparent; transition: box-shadow .15s; }
.tile.speaking::after { box-shadow: inset 0 0 0 3px var(--_accent); }
.tile.offstage { visibility: hidden; width: 2px !important; height: 2px !important; }
.tile.pip { z-index: 2; box-shadow: 0 8px 24px rgb(0 0 0 / .5); }
.tile video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; background: #000; }
.tile.contain video, .tile.screen video, .tile:fullscreen video { object-fit: contain; }
.tile.mirror video { transform: scaleX(-1); }
.tile.novideo video { opacity: 0; }
.tile .avatar { position: absolute; inset: 0; display: none; align-items: center; justify-content: center; }
.tile.novideo .avatar { display: flex; }
.circle { display: flex; align-items: center; justify-content: center; width: min(96px, 34%); aspect-ratio: 1; border-radius: 999px;
  font-size: clamp(16px, 3.2cqmin, 40px); font-weight: 650; color: #fff; }
.tile .label { position: absolute; left: 8px; bottom: 8px; max-width: calc(100% - 16px); display: flex; align-items: center; gap: 6px;
  padding: 3px 9px; border-radius: 8px; background: rgb(0 0 0 / .55); color: #fff; font-size: 12.5px; font-weight: 500; backdrop-filter: blur(4px); }
.tile .label .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.tile .label .mic { display: none; color: #fca5a5; }
.tile.muted .label .mic { display: block; }
.tile .label .relay { display: none; color: #a5b4fc; }
.tile.relay .label .relay { display: block; }
.tile .state { position: absolute; top: 10px; left: 50%; transform: translateX(-50%); display: none; align-items: center; gap: 6px; padding: 4px 10px;
  border-radius: 999px; background: rgb(0 0 0 / .6); color: #fff; font-size: 12px; white-space: nowrap; }
.tile.connecting .state { display: flex; }
.tile .tools { position: absolute; top: 8px; right: 8px; display: flex; gap: 4px; opacity: 0; transition: opacity .15s; }
.tile:hover .tools, .tile:focus-within .tools, .tile.pinned .tools { opacity: 1; }
.tile .tools button { display: inline-flex; width: 32px; height: 32px; align-items: center; justify-content: center; border-radius: 8px; background: rgb(0 0 0 / .55); color: #fff; }
.tile .tools button:hover { background: rgb(0 0 0 / .8); }
.tile .tools button[aria-pressed=true] { background: var(--_accent); color: #fff; }
.tile.pip .tools, .tile.small .tools { display: none; }
.tile.small .label { font-size: 11px; padding: 2px 6px; }
.more { position: absolute; display: flex; align-items: center; justify-content: center; border-radius: calc(var(--_radius) - 2px); background: var(--_tile);
  font-size: 18px; font-weight: 650; transition: background .15s; }
.more:hover { background: var(--_ctl-hover); }
.banner { position: absolute; top: 20px; left: 50%; transform: translateX(-50%); z-index: 5; display: flex; align-items: center; gap: 12px;
  padding: 6px 6px 6px 14px; border-radius: 999px; background: var(--_float); box-shadow: 0 6px 20px rgb(0 0 0 / .4); font-size: 13px; white-space: nowrap; }
.alone { position: absolute; left: 24px; top: 24px; z-index: 4; width: min(360px, calc(100% - 48px)); padding: 16px; border-radius: var(--_radius);
  background: var(--_float); box-shadow: 0 10px 30px rgb(0 0 0 / .3); display: flex; flex-direction: column; gap: 10px; }
.alone .head { display: flex; align-items: flex-start; justify-content: space-between; gap: 8px; }
.alone h3, .panel h3 { margin: 0; font-size: 15px; font-weight: 650; }
.toasts { position: absolute; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 6; display: flex; flex-direction: column; align-items: center; gap: 6px; pointer-events: none; }
.toast { padding: 7px 14px; border-radius: 999px; background: var(--_float); box-shadow: 0 6px 20px rgb(0 0 0 / .4); font-size: 13px; animation: pop .2s ease; }
@keyframes pop { from { opacity: 0; transform: translateY(6px); } }

/* invite box */
.invite { display: flex; flex-direction: column; gap: 8px; }
.linkrow { display: flex; align-items: center; gap: 6px; padding: 8px 12px; border-radius: 10px; background: var(--_soft); border: 1px solid var(--_line); }
.linkrow span { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; }
.actions { display: flex; gap: 8px; flex-wrap: wrap; }

/* side panel */
.panel { width: 320px; flex-shrink: 0; margin: 12px 12px 0 0; border-radius: var(--_radius); background: var(--_panel); display: flex; flex-direction: column; min-height: 0; }
.panel .phead { display: flex; align-items: center; justify-content: space-between; padding: 14px 12px 10px 16px; }
.panel .pbody { flex: 1; min-height: 0; overflow: auto; padding: 0 16px 16px; display: flex; flex-direction: column; gap: 16px; }
.people { display: flex; flex-direction: column; gap: 2px; margin: 0; padding: 0; list-style: none; }
.person { display: flex; align-items: center; gap: 10px; padding: 7px 8px; border-radius: 10px; }
.person:hover { background: var(--_soft); }
.person .circle { width: 32px; font-size: 13px; }
.person .who { flex: 1; min-width: 0; }
.person .who div { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.person .who small { color: var(--_muted); font-size: 12px; }
.person .ico { display: flex; gap: 6px; color: var(--_muted); }
.person .ico .bad { color: #fca5a5; }
.netinfo { font-size: 12px; color: var(--_muted); border-top: 1px solid var(--_line); padding-top: 12px; }

/* control bar */
.bar { display: grid; grid-template-columns: 1fr auto 1fr; align-items: center; gap: 12px; padding: 12px 16px 14px; }
.bar .left { display: flex; align-items: center; gap: 10px; min-width: 0; font-size: 13px; }
.bar .left .room { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.bar .left .sep { width: 1px; height: 14px; background: var(--_line); }
.bar .center, .bar .right { display: flex; align-items: center; gap: 10px; }
.bar .right { justify-content: flex-end; }
.bar .right .ctl { width: 44px; height: 44px; background: transparent; }
.bar .right .ctl:hover { background: var(--_ctl); }
.bar .right .ctl.on { background: color-mix(in srgb, var(--_accent) 30%, transparent); }

/* ---- left / end screen ---- */
.ended { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 14px; padding: 24px; text-align: center; }
.ended h2 { margin: 0; font-size: 22px; font-weight: 650; }

/* ---- modal (settings) ---- */
.modal { position: absolute; inset: 0; z-index: 20; display: flex; align-items: center; justify-content: center; padding: 16px; background: rgb(0 0 0 / .55); }
.dialog { width: min(440px, 100%); max-height: 100%; overflow: auto; padding: 20px; border-radius: var(--_radius); background: var(--_dialog); box-shadow: 0 20px 50px rgb(0 0 0 / .5);
  display: flex; flex-direction: column; gap: 16px; }
.dialog .dhead { display: flex; align-items: center; justify-content: space-between; }
.dialog h3 { margin: 0; font-size: 17px; font-weight: 650; }
.levelbar { height: 6px; border-radius: 3px; background: var(--_soft); overflow: hidden; }
.levelbar i { display: block; height: 100%; width: 0; background: #4ade80; transition: width .08s; }

/* ---- small sizes ---- */
@container call (max-width: 760px) {
  .lobby { grid-template-columns: minmax(0, 1fr); gap: 20px; padding: 16px; align-content: start; }
  .join { max-width: none; }
  .panel { position: absolute; inset: 0 0 0 auto; width: min(340px, 100%); margin: 0; border-radius: 0; z-index: 8; box-shadow: -10px 0 30px rgb(0 0 0 / .4); }
  .bar { grid-template-columns: 1fr; justify-items: center; padding: 10px 8px 12px; }
  .bar .left { display: none; }
  .bar .center, .bar .right { gap: 6px; }
  .bar .right { position: absolute; right: 0; visibility: hidden; }
  .bar .center .extra { display: inline-flex !important; }
  .stagewrap { padding: 8px 8px 0; }
  .alone { left: 16px; top: 16px; width: calc(100% - 32px); }
}
@container call (min-width: 761px) { .bar .center .extra { display: none !important; } }
@container call (max-width: 420px) { .ctl { width: 44px; height: 44px; } .ctl.leave { width: 54px; } .lobby h2 { font-size: 20px; } }
`
