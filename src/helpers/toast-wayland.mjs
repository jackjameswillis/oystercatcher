// Wayland/XWayland toast helper (gjs + GTK3).
// On GNOME Wayland, Electron toplevel windows cannot choose their position
// (the compositor centers them) and mapping one deactivates the focused window.
// This tiny helper runs under XWayland as an override-redirect POPUP window:
// it can position itself top-center, never takes focus, and is click-through.
// Main sends newline-delimited JSON on stdin: {action:'show'|'hide', title, body, kind, streaming}.
import Gtk from 'gi://Gtk?version=3.0';
import Gdk from 'gi://Gdk?version=3.0';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GioUnix from 'gi://GioUnix?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import Cairo from 'cairo';

Gtk.init(null);

const WINDOW_W = 420;
const CARD_MARGIN = 10;
const CARD_W = 400;
const TOP = 40; // below the GNOME top bar
const PAD_X = 14;
const PAD_Y = 12;
const TITLE_GAP = 4;
const MAX_BODY_H = 110;
const KIND_COLORS = {
  info: [0x8a / 255, 0xb4 / 255, 0xf8 / 255],
  listening: [0xff / 255, 0x8a / 255, 0x5c / 255],
  processing: [0xff / 255, 0xc4 / 255, 0x6b / 255],
  error: [0xff / 255, 0x6b / 255, 0x6b / 255],
};

const state = {
  visible: false,
  title: '',
  body: '',
  kind: 'info',
  streaming: false,
};

// ---- drawing ---------------------------------------------------------------

function roundedRect(cr, x, y, w, h, r) {
  cr.newSubPath();
  cr.arc(x + r, y + r, r, Math.PI, 1.5 * Math.PI);
  cr.arc(x + w - r, y + r, r, 1.5 * Math.PI, 2 * Math.PI);
  cr.arc(x + w - r, y + h - r, r, 0, 0.5 * Math.PI);
  cr.arc(x + r, y + h - r, r, 0.5 * Math.PI, Math.PI);
  cr.closePath();
}

function makeLayout(cr, text, font, widthPx) {
  const layout = PangoCairo.create_layout(cr);
  layout.set_font_description(Pango.FontDescription.from_string(font));
  layout.set_width(Math.round(widthPx * Pango.SCALE));
  layout.set_wrap(Pango.WrapMode.WORD_CHAR);
  layout.set_text(text, -1);
  return layout;
}

// Returns { cardH, bodyY } and draws the card into cr (origin at window 0,0).
function drawCard(cr, st, winW) {
  const cardX = CARD_MARGIN;
  const cardY = CARD_MARGIN;
  const innerW = CARD_W - PAD_X * 2;

  const titleLayout = makeLayout(cr, st.title || '', 'Sans Bold 10.5', innerW);
  const bodyText = (st.body || '') + (st.streaming ? '▍' : '');
  const bodyLayout = makeLayout(cr, bodyText, 'Sans 10', innerW);
  const [, th] = titleLayout.get_pixel_size();
  const [, bhRaw] = bodyLayout.get_pixel_size();
  const bh = Math.min(bhRaw, MAX_BODY_H);
  const cardH = PAD_Y + th + (bhRaw > 0 ? TITLE_GAP + bh : 0) + PAD_Y;

  roundedRect(cr, cardX, cardY, CARD_W, cardH, 12);
  cr.setSourceRGBA(24 / 255, 26 / 255, 30 / 255, 0.93);
  cr.fillPreserve();
  cr.setSourceRGBA(1, 1, 1, 0.08);
  cr.setLineWidth(1);
  cr.stroke();

  cr.save();
  roundedRect(cr, cardX + 0.5, cardY + 0.5, CARD_W - 1, cardH - 1, 12);
  cr.clip();

  const color = KIND_COLORS[st.kind] || KIND_COLORS.info;
  cr.setSourceRGBA(color[0], color[1], color[2], 1);
  cr.moveTo(cardX + PAD_X, cardY + PAD_Y);
  PangoCairo.show_layout(cr, titleLayout);

  if (bhRaw > 0) {
    cr.setSourceRGBA(0xe8 / 255, 0xea / 255, 0xed / 255, 1);
    cr.moveTo(cardX + PAD_X, cardY + PAD_Y + th + TITLE_GAP);
    PangoCairo.show_layout(cr, bodyLayout);
  }
  cr.restore();

  return { cardH, totalH: cardH + CARD_MARGIN * 2 + 2 };
}

// ---- window setup ----------------------------------------------------------

const screen = Gdk.Screen.get_default();
const winW = WINDOW_W;
const winX = Math.round((screen.get_width() - winW) / 2);
let winH = 170;
let currentCardH = 150;

const win = new Gtk.Window({ type: Gtk.WindowType.POPUP });
win.set_title('Oystercatcher Toast');
win.set_decorated(false);
win.set_app_paintable(true);
win.set_accept_focus(false);
win.set_focus_on_map(false);
win.set_skip_taskbar_hint(true);
win.set_skip_pager_hint(true);
win.set_keep_above(true);
win.set_default_size(winW, winH);
win.move(winX, TOP);
const visual = screen.get_rgba_visual();
if (visual && screen.is_composited()) win.set_visual(visual);

win.connect('realize', (widget) => {
  try {
    const gdkwin = widget.get_window();
    gdkwin.input_shape_combine_region(new Cairo.Region(), 0, 0);
  } catch (e) {
    printerr(`[toast-helper] input shape failed: ${e.message}`);
  }
});

win.connect('draw', (widget, cr) => {
  cr.setOperator(Cairo.Operator.SOURCE);
  cr.setSourceRGBA(0, 0, 0, 0);
  cr.paint();
  cr.setOperator(Cairo.Operator.OVER);
  if (!state.visible) return true;
  const { totalH } = drawCard(cr, state, winW);
  const needed = Math.max(60, Math.ceil(totalH));
  if (Math.abs(needed - winH) > 1) {
    winH = needed;
    currentCardH = needed - CARD_MARGIN * 2 - 2;
    try { win.resize(winW, winH); } catch { /* noop */ }
  }
  return true;
});

// ---- preview mode (dev): OYSTER_TOAST_PREVIEW=/path/out.png ----------------

const previewPath = GLib.getenv('OYSTER_TOAST_PREVIEW');
if (previewPath) {
  const surface = new Cairo.ImageSurface(Cairo.Format.ARGB32, WINDOW_W, 210);
  const cr = new Cairo.Context(surface);
  cr.setSourceRGB(0x3b / 255, 0x42 / 255, 0x52 / 255);
  cr.paint();
  drawCard(cr, {
    visible: true,
    title: 'Oystercatcher',
    body: 'Your username is jack.',
    kind: 'info',
    streaming: true,
  }, WINDOW_W);
  surface.writeToPNG(previewPath);
  print(`preview written to ${previewPath}`);
} else {
  // ---- stdin JSON protocol --------------------------------------------------
  const stdin = Gio.DataInputStream.new(new GioUnix.InputStream({ fd: 0, close_fd: false }));

  function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.action === 'hide') {
      if (state.visible) {
        state.visible = false;
        win.queue_draw();
      }
      return;
    }
    if (msg.action === 'show') {
      state.visible = true;
      state.title = msg.title ?? '';
      state.body = msg.body ?? '';
      state.kind = msg.kind ?? 'info';
      state.streaming = !!msg.streaming;
      win.queue_draw();
    }
  }

  function readNext() {
    stdin.read_line_async(GLib.PRIORITY_DEFAULT, null, (stream, res) => {
      let line = null;
      try {
        const r = stream.read_line_finish_utf8(res);
        line = Array.isArray(r) ? r[0] : r;
      } catch (e) {
        printerr(`[toast-helper] read error: ${e.message}`);
      }
      if (line === null || line === undefined) {
        Gtk.main_quit();
        return;
      }
      try {
        handleMessage(JSON.parse(line));
      } catch (e) {
        printerr(`[toast-helper] bad message: ${e.message}`);
      }
      readNext();
    });
  }

  win.show_all();
  print('ready');
  readNext();
  Gtk.main();
}
