// Pure helper: toast payload → notify-send(1) arguments (Electron-free, tested).
//
// Used on Hyprland sessions, where native desktop notifications (served by the
// compositor's notification daemon, e.g. Omarchy's Quickshell) are preferable
// to a fullscreen transparent Electron overlay: no always-on-top window over
// the desktop, no Hyprland blur/haze behind it, and nothing to focus/close.
export function notifySendArgs({
  title = '',
  body = '',
  ttl = 6000,
  replaceId = null,
  appName = 'Oystercatcher',
  iconPath = null,
} = {}) {
  const args = ['-a', String(appName)];
  if (iconPath) args.push('-i', String(iconPath));
  // Urgency is deliberately always "normal": daemons (Quickshell/Omarchy at
  // least) keep critical notifications on screen forever, ignoring -t.
  args.push('-u', 'normal');
  if (Number.isFinite(ttl) && ttl > 0) args.push('-t', String(Math.round(ttl)));
  if (replaceId) args.push('-r', String(replaceId));
  args.push('-p', String(title), String(body));
  return args;
}
