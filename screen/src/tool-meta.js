export const TOOL_IMPL = Object.freeze({
  screen_check_app: 'checkApp',
  screen_claim: 'screenClaim',
  screen_claim_app: 'claimApp',
  screen_close: 'closeScreen',
  screen_keepalive: 'keepAlive',
  screen_leases: 'leases',
  screen_modes: 'modes',
  screen_new: 'newScreen',
  screen_pool: 'poolInfo',
  screen_release: 'screenRelease',
  screen_release_app: 'releaseApp',
  screen_risk: 'riskCheck',
  screen_shot_main: 'mainShot',
  screen_use: 'useScreen',
  screen_user_state: 'userState',
  vdisplay_apps: 'apps',
  vdisplay_burst: 'burstCapture',
  vdisplay_choose_method: 'chooseMethod',
  vdisplay_diff: 'screenDiff',
  vdisplay_edge: 'edge',
  vdisplay_find: 'findText',
  vdisplay_find_color: 'findColor',
  vdisplay_find_image: 'findImage',
  vdisplay_fingerprint: 'fingerprint',
  vdisplay_input: 'input',
  vdisplay_launch: 'launch',
  vdisplay_live: 'live',
  vdisplay_live_shot: 'liveShot',
  vdisplay_open: 'open',
  vdisplay_probe: 'probeScreen',
  vdisplay_probe_secure: 'probeSecure',
  vdisplay_return: 'returnToMain',
  vdisplay_risk: 'riskSet',
  vdisplay_roi: 'roi',
  vdisplay_shot: 'shot',
  vdisplay_start: 'start',
  vdisplay_status: 'status',
  vdisplay_stop: 'stop',
  vdisplay_stream: 'streamStart',
  vdisplay_stream_stop: 'streamStop',
  vdisplay_tap_color: 'tapColor',
  vdisplay_tap_id: 'tapId',
  vdisplay_tap_image: 'tapImage',
  vdisplay_tap_text: 'tapText',
  vdisplay_text: 'text',
  vdisplay_ui: 'ui',
  vdisplay_wait_for: 'waitFor',
  vdisplay_wait_stable: 'waitStable',
  vdisplay_window: 'windowState',
});

/* **纯只读**：不改屏状态、不触发 vd.start()/vd.shot()。
 * vd.shot() 第一行是 start()，可能重启编码器、写持久化状态，甚至新建一块屏；
 * OCR/CV 工具（text、find 系列、fingerprint/diff/probe、choose_method、wait_for）
 * 内部都会走到 vd.shot()，所以它们必须参与操作权租约，不能进这个集合。
 * 其它会话想在不抢操作权的情况下看现场，用 status/ui/live_shot 这些纯读接口。 */
export const READ_ONLY_TOOLS = new Set([
  'vdisplay_status',
  'vdisplay_live_shot',
  'vdisplay_ui',
  'vdisplay_window',
  'vdisplay_apps',
  'vdisplay_roi',
  'vdisplay_wait_stable',
  'screen_shot_main',
  'screen_modes',
  'screen_pool',
  'screen_leases',
  'screen_check_app',
  'screen_risk',
]);

export function resolveToolImpl(toolName) {
  return TOOL_IMPL[String(toolName || '')] || null;
}

export function isReadOnlyTool(toolName) {
  return READ_ONLY_TOOLS.has(String(toolName || ''));
}
