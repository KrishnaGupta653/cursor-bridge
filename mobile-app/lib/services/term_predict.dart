import 'package:xterm/xterm.dart';

/// Draws typed characters at once, before the computer echoes them, so typing over a slow link
/// feels local. Like mosh, it checks the screen rather than the bytes: a typed character counts as
/// echoed once its cell holds it and the cursor has moved past, so shells that recolour the line
/// as you type (zsh syntax highlighting) or show suggestions ahead of the cursor still work.
///
/// It only draws once the shell has been seen echoing: after Enter, an arrow or any control key,
/// nothing is drawn until one typed character comes back. So a password prompt, which doesn't
/// echo, never shows what is typed. Drawn cells are put back exactly as they were before the
/// computer's output is written. Nothing is drawn in full-screen apps, over other text (a
/// right-hand prompt stays; a grey suggestion may be drawn over), or where it would
/// wrap.
class TermPredictor {
  /// Printable characters typed but not seen on screen yet, the first at ([_row], [_col]).
  final List<int> _queue = [];
  int _row = 0;
  int _col = 0;
  /// The shell echoed a typed character since the last control key.
  bool _confirmed = false;
  /// The cells under what is drawn, to put back, on [_line] at size [_width] x [_height].
  final List<CellData> _under = [];
  BufferLine? _line;
  int _width = 0;
  int _height = 0;

  bool get showing => _under.isNotEmpty;

  static bool _printable(String s) => s.isNotEmpty && s.codeUnits.every((c) => c >= 0x20 && c < 0x7f);

  /// The user typed [data]; it is also being sent to the computer.
  void typed(Terminal t, String data) {
    _undraw(t);
    if (data == '\x7f' && _queue.isNotEmpty) {
      _queue.removeLast();
    } else if (!_printable(data)) {
      _queue.clear();
      _confirmed = false;
      return;
    } else {
      if (_queue.isEmpty) {
        _row = t.buffer.cursorY;
        _col = t.buffer.cursorX;
      }
      _queue.addAll(data.codeUnits);
    }
    _draw(t);
  }

  /// Output from the computer: puts the screen back, writes it, sees what was echoed, and draws
  /// what is still to come.
  void output(Terminal t, String data) {
    _undraw(t);
    t.write(data);
    if (_queue.isEmpty) return;
    final b = t.buffer;
    final line = b.lines[b.scrollBack + _row];
    while (_queue.isNotEmpty) {
      final atStart = b.cursorY == _row && b.cursorX == _col;
      if (atStart) break; // not echoed yet
      final past = b.cursorY == _row && b.cursorX > _col;
      if (past && _col < t.viewWidth && line.getCodePoint(_col) == _queue.first) {
        _queue.removeAt(0);
        _col++;
        _confirmed = true;
        continue;
      }
      // The screen went another way (a prompt, a completion, other output): stop guessing until
      // an echo is seen again.
      _queue.clear();
      _confirmed = false;
    }
    _draw(t);
  }

  /// The screen was replaced or resized: forget, without touching it.
  void reset() {
    _queue.clear();
    _under.clear();
    _confirmed = false;
  }

  void _draw(Terminal t) {
    if (!_confirmed || _queue.isEmpty || t.isUsingAltBuffer) return;
    final b = t.buffer;
    // Only where the shell's cursor is: otherwise the screen has moved on.
    if (b.cursorY != _row || b.cursorX != _col) return;
    final line = b.lines[b.scrollBack + _row];
    _line = line;
    _width = t.viewWidth;
    _height = t.viewHeight;
    for (var i = 0; i < _queue.length; i++) {
      final x = _col + i;
      // Leave the last column free, so nothing wraps or scrolls.
      if (x >= t.viewWidth - 1) break;
      final c = line.getCodePoint(x);
      if (c != 0 && c != 0x20 && c != _queue[i] && !_suggestion(line, x)) break;
      _under.add(line.createCellData(x));
      line.setCell(x, _queue[i], 1, t.cursor);
    }
    if (_under.isEmpty) return;
    b.setCursor(_col + _under.length, _row);
    t.notifyListeners();
  }

  /// Grey or faint text: how zsh and fish show a suggestion ahead of the cursor.
  static bool _suggestion(BufferLine line, int x) {
    if (line.getAttributes(x) & CellAttr.faint != 0) return true;
    final fg = line.getForeground(x);
    final v = fg & CellColor.valueMask;
    return switch (fg & CellColor.typeMask) {
      CellColor.named => v == 8,
      CellColor.palette => v == 8 || (v >= 236 && v <= 250),
      _ => false,
    };
  }

  void _undraw(Terminal t) {
    if (_under.isEmpty) return;
    final line = _line!;
    // A resize (the keyboard opening) moves lines about: forget, and the shell redraws.
    if (t.viewWidth != _width || t.viewHeight != _height) {
      _under.clear();
      _queue.clear();
      _confirmed = false;
      return;
    }
    for (var i = 0; i < _under.length; i++) {
      line.setCellData(_col + i, _under[i]);
    }
    _under.clear();
    t.buffer.setCursor(_col, _row);
    t.notifyListeners();
  }
}
