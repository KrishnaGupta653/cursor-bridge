import 'dart:convert';

import 'package:http/http.dart' as http;

/// Notifications with the app closed (Web Push through the relay).
///
/// With notifications on, the browser subscribes with the relay's key and the relay keeps the
/// subscription. When a reply this phone asked for arrives while the app is in the background, the
/// relay pushes it. The app says when it goes to the background, so that happens at once rather
/// than after the relay notices the polls have stopped.
class PushSync {
  PushSync({
    required this.get,
    required this.post,
    required this.supported,
    required this.subscribe,
    required this.unsubscribe,
  });

  /// Authenticated relay calls; null when not on the relay.
  final Future<http.Response?> Function(String path, Map<String, String> query) get;
  final Future<http.Response?> Function(String path, Map<String, dynamic> body) post;
  final bool Function() supported;
  final Future<String> Function(String publicKey) subscribe;
  final Future<void> Function() unsubscribe;

  /// The relay has this phone's subscription.
  bool active = false;

  static const unsupported = 'To get notifications with the app closed, add it to the Home Screen and open it from there.';
  static const notOnRelay = 'This relay has no notification keys yet, so you\'ll only be notified while the app is open.';

  /// Subscribes ([want]) or unsubscribes. Returns why notifications with the app closed are not
  /// available, or null.
  Future<String?> sync(bool want) async {
    try {
      if (!want) {
        active = false;
        await post('/api/push', {'action': 'unsubscribe'});
        if (supported()) await unsubscribe();
        return null;
      }
      if (!supported()) return unsupported;
      final info = await get('/api/push', const {});
      if (info == null) return null;
      if (info.statusCode != 200) return 'The relay did not answer (${info.statusCode}).';
      final key = (jsonDecode(info.body) as Map)['data']?['publicKey'];
      if (key is! String || key.isEmpty) return notOnRelay;
      final subscription = jsonDecode(await subscribe(key));
      final saved = await post('/api/push', {'action': 'subscribe', 'subscription': subscription});
      active = saved?.statusCode == 200;
      return active ? null : 'The relay did not save the subscription (${saved?.statusCode}).';
    } catch (e) {
      active = false;
      return 'Notifications could not be set up: $e';
    }
  }

  /// The app came back ([visible]) or went to the background.
  void visible(bool visible) {
    if (!active) return;
    post('/api/push', {'action': visible ? 'here' : 'away'}).catchError((_) => null);
  }
}
