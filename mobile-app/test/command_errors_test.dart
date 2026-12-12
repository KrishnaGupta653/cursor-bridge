import 'package:cursor_remote/services/chat_store.dart';
import 'package:cursor_remote/services/command_errors.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  test('an outdated extension says to reload Cursor', () {
    for (final raw in ['Command is not an allowed remote capability', 'Unknown command type: list_cli_chats']) {
      expect(friendlyCommandError(raw), contains('Developer: Reload Window'));
    }
  });

  test('a relay refusal says to redeploy the relay; other errors pass through', () {
    expect(friendlyCommandError('The relay blocked this command'), contains('redeploy your relay'));
    expect(friendlyCommandError('Not connected'), 'Not connected');
  });

  test('the Agents view shows the plain-language reason', () async {
    final store = ChatStore(send: (c) async => c['type'] == 'list_chats' ? 'Command is not an allowed remote capability' : null);
    await store.refreshChats();
    expect(store.error, contains('Reload Window'));
    store.dispose();
  });
}
