import 'dart:convert';

import 'package:cursor_remote/services/push_service.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;

void main() {
  late List<Map<String, dynamic>> posts;
  late bool unsubscribed;

  PushSync make({String? key = 'BKEY', bool supported = true, bool relay = true, int saveStatus = 200}) {
    posts = [];
    unsubscribed = false;
    return PushSync(
      get: (path, q) async => relay ? http.Response(jsonEncode({'success': true, 'data': {'publicKey': key}}), 200) : null,
      post: (path, body) async {
        posts.add(body);
        return relay ? http.Response('{"success":true}', saveStatus) : null;
      },
      supported: () => supported,
      subscribe: (k) async => jsonEncode({'endpoint': 'https://push.example/$k', 'keys': {'p256dh': 'p', 'auth': 'a'}}),
      unsubscribe: () async => unsubscribed = true,
    );
  }

  test('subscribes with the relay key and reports away and back', () async {
    final p = make();
    expect(await p.sync(true), isNull);
    expect(p.active, isTrue);
    expect(posts.single['action'], 'subscribe');
    expect(posts.single['subscription']['endpoint'], 'https://push.example/BKEY');
    p.visible(false);
    p.visible(true);
    await Future<void>.delayed(Duration.zero);
    expect(posts.skip(1).map((b) => b['action']), ['away', 'here']);
  });

  test('says why when it cannot', () async {
    expect(await make(supported: false).sync(true), PushSync.unsupported);
    expect(await make(key: null).sync(true), PushSync.notOnRelay);
    final p = make(saveStatus: 400);
    expect(await p.sync(true), contains('400'));
    expect(p.active, isFalse);
    p.visible(false);
    expect(posts.length, 1, reason: 'not subscribed: nothing to report');
  });

  test('turning off unsubscribes at the relay and in the browser', () async {
    final p = make();
    await p.sync(true);
    expect(await p.sync(false), isNull);
    expect(p.active, isFalse);
    expect(posts.last['action'], 'unsubscribe');
    expect(unsubscribed, isTrue);
  });
}
