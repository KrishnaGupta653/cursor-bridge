import 'package:cursor_remote/services/term_predict.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:xterm/xterm.dart';

String row(Terminal t, [int y = 0]) {
  final line = t.buffer.lines[y];
  return String.fromCharCodes([for (var x = 0; x < t.viewWidth; x++) line.getCodePoint(x) == 0 ? 0x20 : line.getCodePoint(x)]).trimRight();
}

void main() {
  late Terminal t;
  late TermPredictor p;
  setUp(() {
    t = Terminal()..resize(40, 5);
    p = TermPredictor();
  });

  /// At a `$ ` prompt with `e` typed and echoed, so the shell is known to echo.
  void echoing() {
    t.write(r'$ ');
    p.typed(t, 'e');
    p.output(t, 'e');
  }

  test('draws nothing until the shell is seen echoing, then draws at once', () {
    t.write(r'$ ');
    p.typed(t, 'l');
    expect(row(t), r'$', reason: 'not drawn before an echo');
    p.output(t, 'l');
    expect(row(t), r'$ l');
    p.typed(t, 's');
    expect(row(t), r'$ ls', reason: 'drawn before the echo');
    expect(t.buffer.cursorX, 4);
    p.output(t, 's');
    expect(row(t), r'$ ls');
    expect(p.showing, isFalse);
  });

  test('a slow echo of several keys keeps the rest drawn', () {
    echoing();
    p.typed(t, 'c');
    p.typed(t, 'h');
    p.typed(t, 'o');
    expect(row(t), r'$ echo');
    p.output(t, 'c');
    expect(row(t), r'$ echo');
    p.output(t, 'ho');
    expect(row(t), r'$ echo');
    expect(t.buffer.cursorX, 6);
    expect(p.showing, isFalse);
  });

  test('a shell that recolours the word as you type (zsh highlighting)', () {
    echoing();
    p.typed(t, 'ch');
    expect(row(t), r'$ ech');
    p.output(t, '\b\x1b[1m\x1b[31me\x1b[1m\x1b[31mc\x1b[0m\x1b[39m');
    expect(row(t), r'$ ech', reason: 'c confirmed, h still drawn');
    expect(p.showing, isTrue);
    p.output(t, '\b\b\x1b[1m\x1b[31me\x1b[1m\x1b[31mc\x1b[1m\x1b[31mh\x1b[0m\x1b[39m');
    expect(row(t), r'$ ech');
    expect(p.showing, isFalse);
    p.typed(t, 'o');
    expect(row(t), r'$ echo', reason: 'still trusted after a recoloured echo');
  });

  test('draws over a suggestion of the same letters, and puts it back', () {
    echoing();
    t.write('\x1b[90mcho hi\x1b[39m\b\b\b\b\b\b');
    final grey = t.buffer.lines[0].getForeground(3);
    p.typed(t, 'c');
    expect(row(t), r'$ echo hi');
    expect(t.buffer.cursorX, 4);
    p.output(t, '\b\x1b[4me\x1b[39m\x1b[4mc\x1b[24m');
    expect(p.showing, isFalse);
    expect(t.buffer.lines[0].getForeground(4), grey, reason: 'the rest of the suggestion keeps its colour');
    p.typed(t, 'x');
    expect(row(t), r'$ ecxo hi', reason: 'a grey suggestion may be drawn over');
    p.output(t, 'x\x1b[K');
    expect(row(t), r'$ ecx');
  });

  test('never draws over other text', () {
    echoing();
    t.write('Z\b');
    p.typed(t, 'x');
    expect(p.showing, isFalse);
    expect(row(t), r'$ eZ');
  });

  test('after Enter nothing is drawn: a password prompt stays hidden', () {
    t.write(r'$ ');
    p.typed(t, 's');
    p.output(t, 's');
    p.typed(t, '\r');
    p.output(t, '\r\nPassword:');
    p.typed(t, 'secret');
    expect(row(t, 1), 'Password:');
    p.output(t, '\r\n');
    expect(row(t, 1), 'Password:');
  });

  test('backspace takes back a drawn key', () {
    echoing();
    p.typed(t, 'bc');
    expect(row(t), r'$ ebc');
    p.typed(t, '\x7f');
    expect(row(t), r'$ eb');
    expect(t.buffer.cursorX, 4);
  });

  test('output that goes elsewhere stops the guessing', () {
    echoing();
    p.typed(t, 'b');
    p.output(t, '\r\nsomething else\r\n');
    expect(row(t), r'$ e');
    p.typed(t, 'c');
    expect(p.showing, isFalse);
  });

  test('draws into the gap before a right-hand prompt and leaves the prompt', () {
    t.write(r'$ ' '\x1b[1;30H[prod]\x1b[1;3H');
    p.typed(t, 'a');
    p.output(t, 'a');
    p.typed(t, 'bc');
    expect(row(t), '\$ abc${' ' * 24}[prod]');
    p.output(t, 'bc');
    expect(row(t), '\$ abc${' ' * 24}[prod]');
    expect(t.buffer.cursorX, 5);
  });

  test('never draws in full-screen apps, and a resize forgets safely', () {
    echoing();
    p.typed(t, 'x');
    expect(p.showing, isTrue);
    t.resize(30, 5);
    p.reset();
    p.output(t, 'x');
    t.write('\x1b[?1049h');
    p.typed(t, 'q');
    expect(p.showing, isFalse);
  });
}
