import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';

import 'package:cursor_remote/screens/terminal_screen.dart';
import 'package:cursor_remote/services/terminal_store.dart';

/// A store whose sends are recorded and, over the "relay", settle only when [settle] is called.
class Harness {
  Harness({this.relay = false}) {
    store = TerminalStore(
      send: (command) {
        sent.add(command);
        if (!relay) return Future.value(null);
        final c = Completer<String?>();
        pending.add(c);
        return c.future;
      },
      isRelay: () => relay,
      relayBurst: 1,
      relayPerSecond: 25,
    );
  }

  final bool relay;
  late final TerminalStore store;
  final sent = <Map<String, dynamic>>[];
  final pending = <Completer<String?>>[];

  void settle() {
    for (final c in List.of(pending)) {
      if (!c.isCompleted) c.complete(null);
    }
    pending.clear();
  }

  List<String> typed() => sent.where((c) => c['type'] == 'term_input').map((c) => c['data'] as String).toList();
}

String textOf(TermSession s) => s.terminal.buffer.getText();

void main() {
  test('the first list with no terminals starts one; its scrollback fills the screen', () {
    final h = Harness();
    h.store.refresh();
    h.store.applyInbound({'type': 'terminals', 'terminals': [], 'unavailable': null});
    expect(h.sent.map((c) => c['type']), ['term_list', 'term_open']);
    expect(h.sent.last.containsKey('terminalId'), isFalse);
    expect(h.sent.last['id'], isA<String>());
    expect(h.sent.last['deadline'], isA<int>());
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'title': 'zsh · repo', 'data': 'hello\r\n\$ '});
    expect(h.store.currentId, 't1');
    expect(textOf(h.store.current!), contains('hello'));
    h.store.applyInbound({'type': 'term_output', 'terminalId': 't1', 'data': 'ls output'});
    expect(textOf(h.store.current!), contains('ls output'));
  });

  test('a running terminal on the computer is rejoined instead of starting another', () {
    final h = Harness();
    h.store.refresh();
    h.store.applyInbound({'type': 'terminals', 'terminals': [{'id': 't4', 'title': 'zsh'}]});
    expect(h.sent.last['type'], 'term_open');
    expect(h.sent.last['terminalId'], 't4');
  });

  test('the terminal shown last is shown again if the computer still has it, and is remembered', () {
    final shown = <String>[];
    final sent = <Map<String, dynamic>>[];
    final recording = TerminalStore(
      send: (c) async {
        sent.add(c);
        return null;
      },
      isRelay: () => false,
      preferredId: () => 't2',
      onShown: shown.add,
    );
    recording.refresh();
    recording.applyInbound({'type': 'terminals', 'terminals': [{'id': 't1', 'title': 'a'}, {'id': 't2', 'title': 'b'}]});
    expect(sent.last['terminalId'], 't2');
    recording.applyInbound({'type': 'term_opened', 'terminalId': 't2', 'title': 'b', 'data': ''});
    expect(shown, ['t2']);

    // Gone from the computer: the first running one instead.
    sent.clear();
    final other = TerminalStore(
      send: (c) async {
        sent.add(c);
        return null;
      },
      isRelay: () => false,
      preferredId: () => 'gone',
    );
    other.refresh();
    other.applyInbound({'type': 'terminals', 'terminals': [{'id': 't1', 'title': 'a'}]});
    expect(sent.last['terminalId'], 't1');
    recording.dispose();
    other.dispose();
  });

  test('off on the computer: says why and opens nothing', () {
    final h = Harness();
    h.store.refresh();
    h.store.applyInbound({'type': 'terminals', 'terminals': [], 'unavailable': 'Remote terminal is off'});
    expect(h.store.unavailable, 'Remote terminal is off');
    expect(h.sent.map((c) => c['type']), ['term_list']);
  });

  test('over Wi-Fi keystrokes go at once', () async {
    final h = Harness();
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'data': ''});
    h.store.input('t1', 'l');
    await Future<void>.delayed(const Duration(milliseconds: 5));
    h.store.input('t1', 's');
    await Future<void>.delayed(const Duration(milliseconds: 5));
    expect(h.typed(), ['l', 's']);
  });

  test('over the relay keystrokes are one send at a time, batched while one is on its way', () async {
    final h = Harness(relay: true);
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'data': ''});
    h.store.input('t1', 'g');
    await Future<void>.delayed(const Duration(milliseconds: 5));
    h.store.input('t1', 'i');
    h.store.input('t1', 't');
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(h.typed(), ['g'], reason: 'waits for the send in flight');
    h.settle();
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(h.typed(), ['g', 'it']);
    h.settle();
  });

  test('the echo time is measured from a keystroke to the output that follows it', () async {
    final h = Harness();
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'data': ''});
    expect(h.store.echo, isNull);
    h.store.input('t1', 'l');
    await Future<void>.delayed(const Duration(milliseconds: 30));
    h.store.applyInbound({'type': 'term_output', 'terminalId': 't1', 'data': 'l'});
    expect(h.store.echo!.inMilliseconds, inInclusiveRange(25, 200));
    h.store.applyInbound({'type': 'term_output', 'terminalId': 't1', 'data': 'more output'});
    expect(h.store.echo!.inMilliseconds, inInclusiveRange(25, 200), reason: 'output with no keystroke before it is not timed');
  });

  test('a shell that exits is marked, and a failed command shows its error', () {
    final h = Harness();
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'data': ''});
    h.store.applyInbound({'type': 'term_exit', 'terminalId': 't1', 'exitCode': 0});
    expect(h.store.current!.exited, isTrue);
    expect(textOf(h.store.current!), contains('Exited with code 0'));
    h.store.input('t1', 'x');
    expect(h.typed(), isEmpty, reason: 'nothing is sent to an ended shell');
    h.store.open();
    final id = h.sent.last['id'];
    final claimed = h.store.applyInbound({
      'type': 'command_result', 'correlationId': id, 'success': false,
      'command_type': 'term_open', 'error': '6 terminals are already open. Close one first.',
    });
    expect(claimed, isTrue);
    expect(h.store.error, contains('already open'));
    expect(h.store.opening, isFalse);
    expect(h.store.applyInbound({'type': 'command_result', 'correlationId': 'other', 'command_type': 'list_chats'}), isFalse);
  });

  testWidgets('the Terminal tab shows the shell with the key row, or why it is off', (tester) async {
    tester.view.devicePixelRatio = 3;
    tester.view.physicalSize = const Size(390 * 3, 800 * 3);
    addTearDown(tester.view.reset);
    final h = Harness();
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: TerminalScreen(store: h.store))));
    expect(h.sent.first['type'], 'term_list');
    h.store.applyInbound({'type': 'terminals', 'terminals': [], 'unavailable': null});
    h.store.applyInbound({'type': 'term_opened', 'terminalId': 't1', 'title': 'zsh · repo', 'data': '\$ '});
    await tester.pump();
    expect(find.text('zsh · repo'), findsOneWidget);
    expect(find.text('Esc'), findsOneWidget);
    expect(find.text('^C'), findsOneWidget);
    await tester.tap(find.text('^C'));
    await tester.pump(const Duration(milliseconds: 10));
    expect(h.typed().last, '\x03');
    await tester.tap(find.text('Ctrl'));
    await tester.pump();
    h.store.current!.terminal.textInput('c');
    await tester.pump(const Duration(milliseconds: 10));
    expect(h.typed().last, '\x03', reason: 'sticky Ctrl turns the next letter into its control code');
    h.store.applyInbound({'type': 'terminals', 'terminals': [], 'unavailable': 'Turn it on in Settings'});
    await tester.pump();
    expect(find.text('Terminal is off on your computer'), findsOneWidget);
    expect(find.text('Turn it on in Settings'), findsOneWidget);
    await tester.pumpWidget(const SizedBox());
    h.store.dispose();
    await tester.pump(const Duration(seconds: 1));
  });
}
