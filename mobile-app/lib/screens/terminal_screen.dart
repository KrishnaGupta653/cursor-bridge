import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:xterm/xterm.dart';

import '../services/app_settings.dart';
import '../services/terminal_store.dart';
import '../theme/app_theme.dart';
import '../theme/mono_font.dart';

const _theme = TerminalTheme(
  cursor: Color(0xCC5B8DEF),
  selection: Color(0x665B8DEF),
  foreground: Cr.text,
  background: Cr.bg,
  black: Color(0xFF1A1F2A),
  red: Color(0xFFFF6B6B),
  green: Color(0xFF3DDC97),
  yellow: Color(0xFFF0B429),
  blue: Color(0xFF5B8DEF),
  magenta: Color(0xFFC792EA),
  cyan: Color(0xFF56C8D8),
  white: Color(0xFFD0D4DC),
  brightBlack: Color(0xFF5C6370),
  brightRed: Color(0xFFFF8A8A),
  brightGreen: Color(0xFF6BF0B4),
  brightYellow: Color(0xFFFFD166),
  brightBlue: Color(0xFF82AAFF),
  brightMagenta: Color(0xFFDDB6F2),
  brightCyan: Color(0xFF89DDFF),
  brightWhite: Color(0xFFFFFFFF),
  searchHitBackground: Color(0xFFF0B429),
  searchHitBackgroundCurrent: Color(0xFF3DDC97),
  searchHitForeground: Color(0xFF0A0C10),
);

/// The Terminal tab: shells on the computer, with a key row for what phone keyboards lack.
class TerminalScreen extends StatefulWidget {
  const TerminalScreen({super.key, required this.store});

  final TerminalStore store;

  @override
  State<TerminalScreen> createState() => _TerminalScreenState();
}

class _TerminalScreenState extends State<TerminalScreen> {
  final _controller = TerminalController();
  bool _ctrl = false;
  TerminalStore get store => widget.store;

  @override
  void initState() {
    super.initState();
    // Long-press or drag selects text; a selection shows the Copy bar.
    _controller.addListener(_onSelection);
    // The font sets the cell size, so the first shell opens once it's loaded and the view measured.
    MonoFont.ensure().whenComplete(() {
      if (!mounted) return;
      setState(() {});
      store.show();
    });
  }

  @override
  void dispose() {
    store.hide();
    _controller.removeListener(_onSelection);
    _controller.dispose();
    super.dispose();
  }

  /// Wires [s]'s terminal to the store; a sticky Ctrl turns the next letter into its control code.
  void _wire(TermSession s) {
    s.terminal.onOutput = (data) {
      if (_ctrl && data.length == 1) {
        final c = data.toLowerCase().codeUnitAt(0);
        setState(() => _ctrl = false);
        if (c >= 0x61 && c <= 0x7a) {
          store.input(s.id, String.fromCharCode(c - 0x60));
          return;
        }
      }
      store.input(s.id, data);
    };
    s.terminal.onResize = (cols, rows, _, __) => store.resized(s.id, cols, rows);
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: store,
      builder: (context, _) {
        if (store.unavailable != null) return _off(store.unavailable!);
        final s = store.current;
        return Column(children: [
          _tabs(),
          if (store.error != null) _errorBar(store.error!),
          Expanded(
            child: LayoutBuilder(builder: (context, box) {
              _measure(Size(box.maxWidth - _pad.horizontal, box.maxHeight - _pad.vertical));
              return s == null
                ? Center(
                    child: store.loading || store.opening
                        ? const CircularProgressIndicator(strokeWidth: 2)
                        : FilledButton.icon(
                            onPressed: () => store.open(),
                            icon: const Icon(Icons.add_rounded, size: 18),
                            label: const Text('New terminal'),
                          ),
                  )
                : _view(s);
            }),
          ),
          if (s != null && _controller.selection != null) _selectionBar(s),
          if (s != null && s.exited) _ended(s),
          // Phones lack these keys; a computer's keyboard has them.
          if (s != null && !s.exited && _narrow) _keys(s),
        ]);
      },
    );
  }

  static const _pad = EdgeInsets.fromLTRB(8, 6, 4, 0);

  static const _minFont = 9.0;
  static const _maxFont = 22.0;

  bool get _narrow => MediaQuery.sizeOf(context).width < 720;

  double get _fontSize => AppSettings().terminalFontSize ?? (_narrow ? 12.5 : 13.5);

  TerminalStyle get _style => TerminalStyle(
        fontSize: _fontSize,
        fontFamily: MonoFont.ready ? MonoFont.family : 'monospace',
      );

  void _zoom(double by) {
    final next = (_fontSize + by).clamp(_minFont, _maxFont);
    setState(() => AppSettings().setTerminalFontSize(next));
  }

  // Pinch to resize the text. Raw pointers, so the terminal's own taps, selection and scrolling still work.
  final Map<int, Offset> _pointers = {};
  double? _pinchFrom;
  double _pinchFont = 0;

  double get _pinchSpan {
    final p = _pointers.values.toList();
    return (p[0] - p[1]).distance;
  }

  void _pointerDown(PointerDownEvent e) {
    _pointers[e.pointer] = e.localPosition;
    if (_pointers.length == 2) {
      _pinchFrom = _pinchSpan;
      _pinchFont = _fontSize;
    }
  }

  void _pointerMove(PointerMoveEvent e) {
    if (!_pointers.containsKey(e.pointer)) return;
    _pointers[e.pointer] = e.localPosition;
    final from = _pinchFrom;
    if (_pointers.length != 2 || from == null || from < 20) return;
    // Half-point steps, so the text doesn't re-lay out on every pixel.
    final next = ((_pinchFont * _pinchSpan / from) * 2).round() / 2;
    final size = next.clamp(_minFont, _maxFont).toDouble();
    if (size != _fontSize) setState(() => AppSettings().setTerminalFontSize(size));
  }

  void _pointerUp(PointerEvent e) {
    _pointers.remove(e.pointer);
    if (_pointers.length < 2) _pinchFrom = null;
  }

  void _onSelection() {
    if (mounted) setState(() {});
  }

  /// The view's size in cells, as the terminal will lay it out, so a new shell starts at its real size.
  void _measure(Size area) {
    final painter = TextPainter(
      text: TextSpan(text: 'mmmmmmmmmm', style: _style.toTextStyle()),
      textDirection: TextDirection.ltr,
    )..layout();
    final cell = Size(painter.width / 10, painter.height);
    painter.dispose();
    if (cell.width <= 0 || cell.height <= 0 || area.isEmpty) return;
    store.viewCols = math.max(2, area.width ~/ cell.width);
    store.viewRows = math.max(2, area.height ~/ cell.height);
  }

  Widget _view(TermSession s) {
    _wire(s);
    final narrow = _narrow;
    return Listener(
      onPointerDown: _pointerDown,
      onPointerMove: _pointerMove,
      onPointerUp: _pointerUp,
      onPointerCancel: _pointerUp,
      child: Container(
        color: Cr.bg,
        padding: _pad,
        child: TerminalView(
          s.terminal,
          key: GlobalObjectKey<TerminalViewState>(s.terminal),
          controller: _controller,
          theme: _theme,
          autofocus: !narrow,
          deleteDetection: narrow,
          textStyle: _style,
          readOnly: s.exited,
          keyboardAppearance: Brightness.dark,
        ),
      ),
    );
  }

  /// Shown while text is selected (long-press or drag on the terminal).
  Widget _selectionBar(TermSession s) {
    final range = _controller.selection;
    return Container(
      width: double.infinity,
      decoration: const BoxDecoration(
        color: Cr.surface,
        border: Border(top: BorderSide(color: Cr.borderSubtle)),
      ),
      padding: const EdgeInsets.fromLTRB(14, 4, 6, 4),
      child: Row(children: [
        const Expanded(
          child: Text('Text selected', style: TextStyle(fontSize: 13, color: Cr.textSecondary)),
        ),
        FilledButton.tonalIcon(
          onPressed: range == null
              ? null
              : () async {
                  final text = s.terminal.buffer.getText(range).trimRight();
                  await Clipboard.setData(ClipboardData(text: text));
                  _controller.clearSelection();
                  if (!mounted) return;
                  ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                    const SnackBar(content: Text('Copied'), duration: Duration(seconds: 1)),
                  );
                },
          icon: const Icon(Icons.copy_rounded, size: 16),
          label: const Text('Copy'),
        ),
        IconButton(
          tooltip: 'Clear selection',
          icon: const Icon(Icons.close_rounded, size: 18),
          onPressed: _controller.clearSelection,
        ),
      ]),
    );
  }

  Widget _tabs() {
    final ids = <String>{...store.listed.map((t) => t['id'] as String), ...store.sessions.keys};
    String title(String id) {
      final listed = store.listed.where((t) => t['id'] == id);
      final t = listed.isEmpty ? store.sessions[id]?.title : listed.first['title']?.toString();
      return (t == null || t.isEmpty) ? id : t;
    }

    final visible = ids.where((id) => store.sessions[id]?.exited != true || id == store.currentId).toList();
    return Container(
      height: 44,
      decoration: const BoxDecoration(
        color: Cr.surface,
        border: Border(bottom: BorderSide(color: Cr.borderSubtle)),
      ),
      child: Row(children: [
        Expanded(
          child: ListView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 6),
            children: [
              for (final id in visible) _tab(id, title(id)),
            ],
          ),
        ),
        if (store.echo != null) _echo(store.echo!),
        // Phones pinch the terminal to resize its text.
        if (!_narrow) ...[
          IconButton(
            tooltip: 'Smaller text',
            visualDensity: VisualDensity.compact,
            icon: const Icon(Icons.text_decrease_rounded, size: 18),
            onPressed: _fontSize > _minFont ? () => _zoom(-1) : null,
          ),
          IconButton(
            tooltip: 'Larger text',
            visualDensity: VisualDensity.compact,
            icon: const Icon(Icons.text_increase_rounded, size: 18),
            onPressed: _fontSize < _maxFont ? () => _zoom(1) : null,
          ),
        ],
        IconButton(
          tooltip: 'New terminal',
          icon: store.opening
              ? const SizedBox(width: 16, height: 16, child: CircularProgressIndicator(strokeWidth: 2))
              : const Icon(Icons.add_rounded, size: 20),
          onPressed: store.opening ? null : () => store.open(),
        ),
      ]),
    );
  }

  /// How quickly typing echoes back: green when it feels instant, amber when it lags.
  Widget _echo(Duration echo) {
    final ms = echo.inMilliseconds;
    final color = ms < 150 ? Cr.success : (ms < 400 ? Cr.warning : Cr.danger);
    return Tooltip(
      message: 'Typing echoes back in about $ms ms',
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 4),
        child: Row(mainAxisSize: MainAxisSize.min, children: [
          Container(width: 6, height: 6, decoration: BoxDecoration(color: color, shape: BoxShape.circle)),
          const SizedBox(width: 5),
          Text('$ms ms', style: const TextStyle(fontSize: 11.5, color: Cr.textSecondary, fontFeatures: [FontFeature.tabularFigures()])),
        ]),
      ),
    );
  }

  Widget _ended(TermSession s) => Container(
        width: double.infinity,
        decoration: const BoxDecoration(
          color: Cr.surface,
          border: Border(top: BorderSide(color: Cr.borderSubtle)),
        ),
        padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
        child: Row(children: [
          const Icon(Icons.power_settings_new_rounded, size: 16, color: Cr.textFaint),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              s.exitCode == null ? 'This terminal was closed.' : 'The shell exited with code ${s.exitCode}.',
              style: const TextStyle(fontSize: 13, color: Cr.textSecondary),
            ),
          ),
          FilledButton.tonalIcon(
            onPressed: () {
              _forget(s.id);
              store.open();
            },
            icon: const Icon(Icons.refresh_rounded, size: 16),
            label: const Text('New shell'),
          ),
        ]),
      );

  Widget _tab(String id, String title) {
    final selected = id == store.currentId;
    final exited = store.sessions[id]?.exited == true;
    return Padding(
      padding: const EdgeInsets.only(right: 6),
      child: Material(
        color: selected ? Cr.accentSoft : Cr.surfaceHigh,
        borderRadius: BorderRadius.circular(Cr.radiusSm),
        child: InkWell(
          borderRadius: BorderRadius.circular(Cr.radiusSm),
          onTap: () => store.select(id),
          child: Padding(
            padding: const EdgeInsets.only(left: 10, right: 2),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Icon(Icons.terminal_rounded, size: 14, color: exited ? Cr.textFaint : (selected ? Cr.accent : Cr.textSecondary)),
              const SizedBox(width: 6),
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 160),
                child: Text(title,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: 12, color: selected ? Cr.text : Cr.textSecondary)),
              ),
              IconButton(
                tooltip: exited ? 'Remove' : 'Close terminal',
                visualDensity: VisualDensity.compact,
                iconSize: 14,
                constraints: const BoxConstraints(minWidth: 28, minHeight: 28),
                icon: const Icon(Icons.close_rounded),
                onPressed: () => exited ? _forget(id) : _confirmClose(id, title),
              ),
            ]),
          ),
        ),
      ),
    );
  }

  void _forget(String id) {
    store.sessions.remove(id);
    if (store.currentId == id) {
      store.currentId = null;
      final next = store.listed.isNotEmpty ? store.listed.first['id'] as String? : null;
      if (next != null) store.select(next);
    }
    setState(() {});
  }

  Future<void> _confirmClose(String id, String title) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (context) => AlertDialog(
        title: const Text('Close terminal?'),
        content: Text('This ends “$title” on the computer, and anything still running in it.'),
        actions: [
          TextButton(onPressed: () => Navigator.pop(context, false), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(context, true), child: const Text('Close')),
        ],
      ),
    );
    if (ok == true) store.close(id);
  }

  Widget _errorBar(String error) => Container(
        width: double.infinity,
        color: Cr.danger.withValues(alpha: 0.12),
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
        child: Row(children: [
          const Icon(Icons.error_outline_rounded, size: 16, color: Cr.danger),
          const SizedBox(width: 8),
          Expanded(child: Text(error, style: const TextStyle(color: Cr.danger, fontSize: 12.5))),
          IconButton(
            tooltip: 'Dismiss',
            iconSize: 16,
            visualDensity: VisualDensity.compact,
            icon: const Icon(Icons.close_rounded, color: Cr.danger),
            onPressed: () => setState(() => store.error = null),
          ),
        ]),
      );

  /// Keys phone keyboards lack. Arrows and Tab go through the terminal, so full-screen apps get the right codes.
  Widget _keys(TermSession s) {
    Widget key(String label, VoidCallback onTap, {bool on = false, String? tip}) => Padding(
          padding: const EdgeInsets.only(right: 4),
          child: Tooltip(
            message: tip ?? label,
            child: Material(
              color: on ? Cr.accentSoft : Cr.surfaceHigh,
              borderRadius: BorderRadius.circular(6),
              child: InkWell(
                borderRadius: BorderRadius.circular(6),
                onTap: onTap,
                child: Container(
                  constraints: const BoxConstraints(minWidth: 40, minHeight: 36),
                  alignment: Alignment.center,
                  padding: const EdgeInsets.symmetric(horizontal: 8),
                  child: Text(label,
                      style: TextStyle(
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                          color: on ? Cr.accent : Cr.textSecondary)),
                ),
              ),
            ),
          ),
        );
    void press(TerminalKey k) => s.terminal.keyInput(k);
    void send(String data) => store.input(s.id, data);
    return Container(
      width: double.infinity,
      decoration: const BoxDecoration(
        color: Cr.surface,
        border: Border(top: BorderSide(color: Cr.borderSubtle)),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 5),
      // The cursor pad stays outside the scrolling row, so sliding on it moves the cursor, not the row.
      child: Row(children: [
        _CursorPad(onKey: press),
        const SizedBox(width: 4),
        Expanded(
      child: SingleChildScrollView(
        scrollDirection: Axis.horizontal,
        child: Row(children: [
          key('Esc', () => press(TerminalKey.escape)),
          key('Tab', () => press(TerminalKey.tab)),
          key('Ctrl', () => setState(() => _ctrl = !_ctrl), on: _ctrl, tip: 'Ctrl + the next letter'),
          key('^C', () => send('\x03'), tip: 'Interrupt (Ctrl-C)'),
          key('←', () => press(TerminalKey.arrowLeft), tip: 'Left'),
          key('↑', () => press(TerminalKey.arrowUp), tip: 'Up'),
          key('↓', () => press(TerminalKey.arrowDown), tip: 'Down'),
          key('→', () => press(TerminalKey.arrowRight), tip: 'Right'),
          key('^D', () => send('\x04'), tip: 'End of input (Ctrl-D)'),
          key('^Z', () => send('\x1a'), tip: 'Suspend (Ctrl-Z)'),
          key('|', () => send('|')),
          key('~', () => send('~')),
          key('/', () => send('/')),
          key('-', () => send('-')),
          key('Paste', () async {
            final clip = await Clipboard.getData(Clipboard.kTextPlain);
            final text = clip?.text;
            if (text != null && text.isNotEmpty) s.terminal.paste(text);
          }),
          if (kIsWeb || defaultTargetPlatform == TargetPlatform.android || defaultTargetPlatform == TargetPlatform.iOS)
            key('⌨', () => GlobalObjectKey<TerminalViewState>(s.terminal).currentState?.requestKeyboard(), tip: 'Show keyboard'),
        ]),
      ),
        ),
      ]),
    );
  }

  Widget _off(String reason) => Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.all(24),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 440),
            child: Column(mainAxisSize: MainAxisSize.min, children: [
              const Icon(Icons.terminal_rounded, size: 40, color: Cr.textFaint),
              const SizedBox(height: 14),
              const Text('Terminal is off on your computer',
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 17, fontWeight: FontWeight.w600, color: Cr.text)),
              const SizedBox(height: 10),
              Text(reason,
                  textAlign: TextAlign.center,
                  style: const TextStyle(fontSize: 13.5, height: 1.45, color: Cr.textSecondary)),
              const SizedBox(height: 18),
              OutlinedButton.icon(
                onPressed: () => store.refresh(),
                icon: const Icon(Icons.refresh_rounded, size: 18),
                label: const Text('Check again'),
              ),
            ]),
          ),
        ),
      );
}

/// Slide a finger on it to move the cursor: each step sends an arrow key, like a trackpad.
class _CursorPad extends StatefulWidget {
  const _CursorPad({required this.onKey});

  final void Function(TerminalKey key) onKey;

  @override
  State<_CursorPad> createState() => _CursorPadState();
}

class _CursorPadState extends State<_CursorPad> {
  static const _step = 14.0;
  Offset _carry = Offset.zero;
  bool _active = false;

  void _move(Offset delta) {
    _carry += delta;
    // One axis at a time, so a slightly diagonal swipe doesn't jump lines.
    while (_carry.dx.abs() >= _step && _carry.dx.abs() >= _carry.dy.abs()) {
      widget.onKey(_carry.dx > 0 ? TerminalKey.arrowRight : TerminalKey.arrowLeft);
      _carry = Offset(_carry.dx - _step * _carry.dx.sign, 0);
    }
    while (_carry.dy.abs() >= _step * 2 && _carry.dy.abs() > _carry.dx.abs()) {
      widget.onKey(_carry.dy > 0 ? TerminalKey.arrowDown : TerminalKey.arrowUp);
      _carry = Offset(0, _carry.dy - _step * 2 * _carry.dy.sign);
    }
  }

  @override
  Widget build(BuildContext context) {
    return Tooltip(
      message: 'Slide to move the cursor',
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onPanStart: (_) => setState(() {
          _active = true;
          _carry = Offset.zero;
        }),
        onPanUpdate: (d) => _move(d.delta),
        onPanEnd: (_) => setState(() => _active = false),
        onPanCancel: () => setState(() => _active = false),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 120),
          constraints: const BoxConstraints(minWidth: 56, minHeight: 36),
          alignment: Alignment.center,
          padding: const EdgeInsets.symmetric(horizontal: 10),
          decoration: BoxDecoration(
            color: _active ? Cr.accentSoft : Cr.surfaceHigh,
            borderRadius: BorderRadius.circular(6),
            border: Border.all(color: _active ? Cr.accent.withValues(alpha: 0.5) : Cr.borderSubtle),
          ),
          child: Icon(Icons.open_with_rounded, size: 18, color: _active ? Cr.accent : Cr.textSecondary),
        ),
      ),
    );
  }
}
