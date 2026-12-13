/// Browser notifications only exist on web.
bool get notificationsSupported => false;

/// 'granted', 'denied' or 'default'.
String get notificationPermission => 'denied';

Future<bool> requestNotifications() async => false;

bool get pageHidden => false;

void showNotification(String title, String body, {required String tag, void Function()? onTap}) {}

bool get pushSupported => false;

Future<String> pushSubscribe(String publicKey) async => throw UnsupportedError('Web Push needs the web app');

Future<void> pushUnsubscribe() async {}

void onOpenChat(void Function(String source, String chatId) open) {}
