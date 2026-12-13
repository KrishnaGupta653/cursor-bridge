import 'dart:js_interop';
import 'dart:js_interop_unsafe';

/// iOS Safari only has notifications for a site added to the Home Screen.
bool get notificationsSupported => globalContext.has('Notification');

JSFunction get _notification => globalContext['Notification'] as JSFunction;

/// 'granted', 'denied' or 'default'.
String get notificationPermission =>
    notificationsSupported ? (_notification['permission'] as JSString).toDart : 'denied';

Future<bool> requestNotifications() async {
  if (!notificationsSupported) return false;
  if (notificationPermission == 'granted') return true;
  final result = await _notification.callMethod<JSPromise<JSString>>('requestPermission'.toJS).toDart;
  return result.toDart == 'granted';
}

bool get pageHidden => ((globalContext['document'] as JSObject)['hidden'] as JSBoolean).toDart;

/// One notification per [tag]: a newer one for the same chat replaces it.
void showNotification(String title, String body, {required String tag, void Function()? onTap}) {
  if (notificationPermission != 'granted') return;
  final options = JSObject()
    ..['body'] = body.toJS
    ..['tag'] = tag.toJS
    ..['icon'] = 'icons/Icon-192.png'.toJS;
  final n = _notification.callAsConstructor<JSObject>(title.toJS, options);
  n['onclick'] = (() {
    globalContext.callMethod('focus'.toJS);
    n.callMethod('close'.toJS);
    onTap?.call();
  }).toJS;
}

// ---- Web Push (web/push/client.js) --------------------------------------------

JSObject? get _push => globalContext.has('crPush') ? globalContext['crPush'] as JSObject : null;

/// Notifications that reach the phone with the app closed. iOS has them only on the Home Screen.
bool get pushSupported => (_push?.callMethod<JSBoolean>('supported'.toJS))?.toDart ?? false;

/// Subscribes this browser with the relay's [publicKey]; the subscription as JSON.
Future<String> pushSubscribe(String publicKey) async =>
    (await _push!.callMethod<JSPromise<JSString>>('subscribe'.toJS, publicKey.toJS).toDart).toDart;

Future<void> pushUnsubscribe() async {
  final p = _push;
  if (p != null) await p.callMethod<JSPromise<JSAny?>>('unsubscribe'.toJS).toDart;
}

/// A tapped notification asks to open a chat: [source] is 'agents' or 'cli'.
void onOpenChat(void Function(String source, String chatId) open) {
  globalContext['crOnOpenChat'] = ((JSString source, JSString chatId) => open(source.toDart, chatId.toDart)).toJS;
  if (globalContext.has('crOpenChat')) {
    final launch = globalContext['crOpenChat'] as JSObject;
    globalContext.delete('crOpenChat'.toJS);
    open((launch['source'] as JSString).toDart, (launch['chatId'] as JSString).toDart);
  }
}
