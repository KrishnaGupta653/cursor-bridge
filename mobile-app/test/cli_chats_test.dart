import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

import 'package:cursor_remote/screens/agent_control_center.dart';
import 'package:cursor_remote/services/chat_store.dart';
import 'package:cursor_remote/theme/app_theme.dart';

const older = 'aaaaaaaa-1111-2222-3333-444444444444';
const newest = 'bbbbbbbb-1111-2222-3333-444444444444';

Map<String, dynamic> cliRow(String id, String title, String folder, {String status = 'done'}) =>
    {'id': id, 'title': title, 'group': folder, 'repoName': folder, 'status': status, 'inSidebar': false};

Map<String, dynamic> cliList() => {
      'type': 'chats',
      'source': 'cli',
      'sidebar': true,
      'offset': 0,
      'chats': [cliRow(newest, 'CC-PRS', 'krishnagupta'), cliRow(older, 'agg-ser', 'krishnagupta')],
    };

(ChatStore, List<Map<String, dynamic>>, List<String>) cliStore({String? preferred}) {
  final sent = <Map<String, dynamic>>[];
  final opened = <String>[];
  final store = ChatStore(
    send: (c) async {
      sent.add(c);
      return null;
    },
    source: 'cli',
    autoOpen: true,
    preferredChatId: () => preferred,
    onOpen: opened.add,
  );
  return (store, sent, opened);
}

void main() {
  test('every command is tagged for CLI chats', () async {
    final (store, sent, _) = cliStore();
    await store.refreshChats();
    store.watchChats();
    expect(sent.map((c) => c['source']).toSet(), {'cli'});
    store.dispose();
  });

  test('the first list opens the last chat used, else the newest; only once per connection', () async {
    var (store, sent, opened) = cliStore(preferred: older);
    store.applyInbound(cliList());
    expect(store.selectedChatId, older);
    expect(sent.last['type'], 'get_chat');
    expect(opened, [older], reason: 'the opened chat is remembered');
    store.startNewChat();
    store.applyInbound(cliList());
    expect(store.draft, isTrue, reason: 'a later list never takes the user out of New Chat');
    store.dispose();

    (store, sent, opened) = cliStore(preferred: 'gone-0000-0000-0000-000000000000');
    store.applyInbound(cliList());
    expect(store.selectedChatId, newest);
    store.dispose();
  });

  test('without openNewest, only the remembered chat is opened', () async {
    ChatStore store(String? preferred) => ChatStore(
          send: (_) async => null,
          source: 'cli',
          autoOpen: true,
          openNewest: false,
          preferredChatId: () => preferred,
        );
    final remembered = store(older)..applyInbound(cliList());
    expect(remembered.selectedChatId, older);
    final none = store('gone-0000-0000-0000-000000000000')..applyInbound(cliList());
    expect(none.selectedChatId, isNull, reason: 'the chat list stays on screen');
    remembered.dispose();
    none.dispose();
  });

  test('a failed run shows the CLI\'s reason; Stop is not an error', () async {
    final (store, sent, _) = cliStore();
    store.applyInbound(cliList());
    await store.sendPrompt('fix the build');
    final id = sent.last['id'] as String;
    store.applyInbound({'type': 'chat_response', 'source': 'cli', 'correlationId': id, 'chatId': newest, 'success': false, 'error': 'Authentication required'});
    expect(store.error, 'Authentication required');
    expect(store.awaitingReply, isFalse);

    store.clearError();
    await store.sendPrompt('again');
    final id2 = sent.last['id'] as String;
    store.applyInbound({'type': 'chat_response', 'source': 'cli', 'correlationId': id2, 'chatId': newest, 'success': true, 'stopped': true});
    expect(store.error, isNull);
    store.dispose();
  });

  test('an extension too old for CLI chats is named as the problem', () async {
    final (store, sent, _) = cliStore();
    await store.refreshChats();
    // The old extension sends its Agents list untagged (it goes to the other store); only this arrives here.
    store.applyInbound({'type': 'command_result', 'correlationId': sent.last['id'], 'success': true, 'command_type': 'list_chats'});
    expect(store.loadingChats, isFalse);
    expect(store.error, contains('Reload Window'));
    store.dispose();
  });

  test('model and mode picks go to the CLI chat, tagged for CLI chats', () async {
    final (store, sent, _) = cliStore();
    store.applyInbound(cliList());
    await store.loadModels();
    await store.setModel('GPT-5.2');
    await store.setMode('Plan');
    final picks = sent.where((c) => c['type'] == 'list_models' || c['type'] == 'set_model' || c['type'] == 'set_mode');
    expect(picks.map((c) => [c['type'], c['source'], c['chatId']]).toList(), [
      ['list_models', 'cli', null],
      ['set_model', 'cli', newest],
      ['set_mode', 'cli', newest],
    ]);
    store.applyInbound({
      'type': 'composer_state',
      'source': 'cli',
      'chatId': newest,
      'state': {
        'chatId': newest,
        'model': 'GPT-5.2',
        'mode': 'Plan',
        'environment': 'Cursor CLI · krishnagupta  ·  Approvals: Run Everything',
        'available': {'model': true, 'mode': true, 'stop': false, 'prompt': true},
      },
    });
    expect(store.liveComposer?.model, 'GPT-5.2');
    expect(store.liveComposer?.environment, contains('Approvals: Run Everything'));
    store.dispose();
  });

  testWidgets('CLI chats list by folder without Cursor-sidebar actions, and New Chat explains where it runs', (tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.view.physicalSize = const Size(1400, 900);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final (store, _, _) = cliStore();
    store.applyInbound(cliList());
    await tester.pumpWidget(MaterialApp(theme: buildCrDarkTheme(), home: Scaffold(body: AgentsShell(store: store))));
    await tester.pump();
    expect(find.text('CC-PRS'), findsWidgets);
    expect(find.text('agg-ser'), findsOneWidget);
    expect(find.text('krishnagupta'), findsWidgets, reason: 'the folder is the group');
    expect(find.byTooltip('Pin'), findsNothing);
    expect(find.byTooltip('Archive'), findsNothing);
    store.startNewChat();
    await tester.pump();
    expect(find.textContaining('The Cursor CLI starts a new chat'), findsOneWidget);
    store.dispose();
  });
}
