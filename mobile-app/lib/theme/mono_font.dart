import 'package:flutter/services.dart';

/// The monospace font for the terminal and for code in chats. The web build has no system monospace
/// font, so it is bundled, and loaded only when first needed, so the app's first load stays small.
class MonoFont {
  static const family = 'CrTermMono';
  static Future<void>? _loading;
  static bool ready = false;

  static Future<void> ensure() => _loading ??= () async {
        try {
          final loader = FontLoader(family)
            ..addFont(rootBundle.load('assets/fonts/JetBrainsMonoNerdFontMono-Regular.ttf'));
          await loader.load();
          ready = true;
        } catch (_) {
          // The fallback fonts still draw usable text.
        }
      }();
}
