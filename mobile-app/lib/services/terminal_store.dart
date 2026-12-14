import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:xterm/xterm.dart';

import 'term_predict.dart';

/// One shell on the computer, as this phone shows it.
class TermSession {
  TermSession(this.id, {this.title = ''}) : terminal = Terminal(maxLines: 5000);

  final String id;
  String title;
  Terminal terminal;
  bool exited = false;
  int? exitCode;
  /// Typed characters drawn before the computer echoes them.
  final TermPredictor predict = TermPredictor();
}

/// Terminals on the computer: the list, the one on screen, and keystrokes paced for the link.
class TerminalStore extends ChangeNotifier {
  TerminalStore({
    required this.send,
    required this.isRelay,
    this.relayBurst = 5,
    this.relayPerSecond = 4,
    this.preferredId,
    this.onShown,
  });

  /// The terminal to show first when none is on screen, if the computer still has it.
  final String? Function()? preferredId;
  /// Called with each terminal put on screen, so it can be remembered.
  final void Function(String id)? onShown;

  /// Sends a command; returns why it didn't reach the computer, or null.
  final Future<String?> Function(Map<String, dynamic> command) send;
  /// Over the relay every message is a request, so keystrokes are paced: up to [relayBurst] sends go
  /// at once, then [relayPerSecond] a second, with what is typed meanwhile batched.
  final bool Function() isRelay;
  final int relayBurst;
  final double relayPerSecond;

  /// The computer's terminals, from the last `terminals` reply.
  List<Map<String, dynamic>> listed = const [];
  final Map<String, TermSession> sessions = {};
  String? currentId;
  /// Why terminals can't be used (off on the computer…), or null.
  String? unavailable;
  String? error;
  bool loading = false;
  bool opening = false;
  bool _listedOnce = false;
  bool get listedOnce => _listedOnce;

  TermSession? get current => currentId == null ? null : sessions[currentId];

  /// How long the last keystrokes took to echo back (send to first output), smoothed; null until measured.
  Duration? echo;
  DateTime? _typedAt;

  void _measured() {
    final at = _typedAt;
    if (at == null) return;
    _typedAt = null;
    final ms = DateTime.now().difference(at).inMilliseconds;
    // Long gaps are a command running, not the connection.
    if (ms > 3000) return;
    final prev = echo?.inMilliseconds;
    echo = Duration(milliseconds: prev == null ? ms : (prev * 0.6 + ms * 0.4).round());
    _notify();
  }

  final Map<String, String> _sent = {};
  int _seq = 0;
  Timer? _renew;
  Timer? _resizeTimer;
  bool _disposed = false;

  String _nextId() => 'term-${DateTime.now().microsecondsSinceEpoch}-${_seq++}';

  Future<String?> _command(String type, [Map<String, dynamic> fields = const {}]) async {
    final id = _nextId();
    _sent[id] = type;
    if (_sent.length > 100) _sent.remove(_sent.keys.first);
    final err = await send({
      'type': type,
      'id': id,
      'deadline': DateTime.now().add(const Duration(minutes: 1)).millisecondsSinceEpoch,
      ...fields,
    });
    if (err != null) {
      _sent.remove(id);
      _failed(type, err);
    }
    return err;
  }

  void _failed(String type, String err) {
    if (type == 'term_list') loading = false;
    if (type == 'term_open') opening = false;
    error = err;
    _notify();
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  // ---- Screen lifecycle -------------------------------------------------------

  /// The Terminal tab is on screen: list terminals and keep this phone attached.
  void show() {
    refresh();
    _renew?.cancel();
    _renew = Timer.periodic(const Duration(seconds: 60), (_) => _command('term_list'));
  }

  void hide() {
    _renew?.cancel();
    _renew = null;
    _flushNow();
  }

  /// After a reconnect: the computer may have restarted, so attach again from its list.
  void resync() {
    if (_renew != null) refresh(reattach: true);
  }

  bool _reattach = false;

  void refresh({bool reattach = false}) {
    loading = true;
    error = null;
    _reattach = reattach || _reattach;
    _notify();
    _command('term_list');
  }

  /// The terminal view's size in cells, measured by the screen.
  int? viewCols;
  int? viewRows;

  /// A new shell, or [id]'s running one (with its scrollback), at the view's size.
  void open([String? id]) {
    opening = true;
    error = null;
    _notify();
    _command('term_open', {
      if (id != null) 'terminalId': id,
      'cols': viewCols ?? current?.terminal.viewWidth ?? 80,
      'rows': viewRows ?? current?.terminal.viewHeight ?? 24,
    });
  }

  void close(String id) {
    _command('term_close', {'terminalId': id});
  }

  // ---- Input ------------------------------------------------------------------

  String? _pendingFor;
  String _pending = '';
  bool _inflight = false;
  late double _tokens = relayBurst.toDouble();
  DateTime _refilledAt = DateTime.now();
  Timer? _inputTimer;

  void _refill() {
    final now = DateTime.now();
    _tokens = (_tokens + now.difference(_refilledAt).inMicroseconds / 1e6 * relayPerSecond).clamp(0, relayBurst.toDouble());
    _refilledAt = now;
  }

  /// Keystrokes for [id]: sent at once, or batched while a send is on its way.
  void input(String id, String data) {
    final s = sessions[id];
    if (s == null || s.exited || data.isEmpty) return;
    s.predict.typed(s.terminal, data);
    if (_pendingFor != null && _pendingFor != id) _flushNow();
    _pendingFor = id;
    _pending += data;
    _schedule();
  }

  void _schedule() {
    if (_inflight || _inputTimer != null || _pending.isEmpty) return;
    var wait = Duration.zero;
    if (isRelay()) {
      _refill();
      if (_tokens < 1) wait = Duration(milliseconds: ((1 - _tokens) / relayPerSecond * 1000).ceil());
    }
    _inputTimer = Timer(wait, () {
      _inputTimer = null;
      _flushNow();
    });
  }

  void _flushNow() {
    _inputTimer?.cancel();
    _inputTimer = null;
    final id = _pendingFor;
    if (id == null || _pending.isEmpty) return;
    // The computer takes at most 64 KB per message; a long paste goes in parts.
    final data = _pending.length > 60000 ? _pending.substring(0, 60000) : _pending;
    _pending = _pending.substring(data.length);
    _inflight = true;
    _typedAt ??= DateTime.now();
    if (isRelay()) {
      _refill();
      _tokens = (_tokens - 1).clamp(0, relayBurst.toDouble());
    }
    _command('term_input', {'terminalId': id, 'data': data}).whenComplete(() {
      _inflight = false;
      _schedule();
    });
  }

  /// The view's size changed; the shell is told once it settles.
  void resized(String id, int cols, int rows) {
    _resizeTimer?.cancel();
    _resizeTimer = Timer(const Duration(milliseconds: 250), () {
      final s = sessions[id];
      s?.predict.reset();
      if (s != null && !s.exited) _command('term_resize', {'terminalId': id, 'cols': cols, 'rows': rows});
    });
  }

  // ---- Inbound ----------------------------------------------------------------

  /// Claims terminal messages and the results of terminal commands.
  bool applyInbound(Map<String, dynamic> m) {
    switch (m['type']) {
      case 'terminals':
        _onList(m);
        return true;
      case 'term_opened':
        _onOpened(m);
        return true;
      case 'term_output':
        final s = sessions[m['terminalId']];
        final data = m['data'];
        if (s != null && data is String) {
          s.predict.output(s.terminal, data);
          if (s.id == currentId) _measured();
        }
        return true;
      case 'term_exit':
        _onExit(m);
        return true;
      case 'command_result':
        final type = _sent.remove(m['correlationId'] ?? m['id']);
        final commandType = m['command_type']?.toString() ?? '';
        if (type == null && !commandType.startsWith('term_')) return false;
        if (m['success'] == false) {
          final err = (m['error'] ?? m['error_message'] ?? 'Terminal command failed').toString();
          if (err.contains('has ended')) {
            final s = sessions[m['terminalId']] ?? current;
            if (s != null) s.exited = true;
          }
          _failed(type ?? commandType, err);
        }
        return true;
    }
    return false;
  }

  void _onList(Map<String, dynamic> m) {
    loading = false;
    _listedOnce = true;
    final reason = m['unavailable'];
    unavailable = reason is String && reason.isNotEmpty ? reason : null;
    final raw = m['terminals'];
    listed = raw is List ? raw.whereType<Map>().map((t) => Map<String, dynamic>.from(t)).toList() : const [];
    final live = listed.map((t) => t['id']).toSet();
    for (final s in sessions.values) {
      if (!live.contains(s.id)) s.exited = true;
    }
    if (unavailable == null) {
      final cur = current;
      if (cur != null && !cur.exited && _reattach) {
        open(cur.id);
      } else if (cur == null || cur.exited) {
        // Show the remembered terminal, else a running one, else start one.
        final preferred = preferredId?.call();
        final next = listed.any((t) => t['id'] == preferred)
            ? preferred
            : (listed.isNotEmpty ? listed.first['id'] as String? : null);
        if (cur == null || next != null) open(next);
      }
    }
    _reattach = false;
    _notify();
  }

  void _onOpened(Map<String, dynamic> m) {
    final id = m['terminalId'];
    if (id is! String) return;
    opening = false;
    final s = sessions.putIfAbsent(id, () => TermSession(id));
    s.title = (m['title'] ?? s.title).toString();
    s.exited = false;
    // The reply carries all the scrollback, so start from a clean screen.
    final old = s.terminal;
    s.predict.reset();
    s.terminal = Terminal(maxLines: 5000);
    s.terminal.resize(viewCols ?? old.viewWidth, viewRows ?? old.viewHeight);
    final data = m['data'];
    if (data is String) s.terminal.write(data);
    currentId = id;
    onShown?.call(id);
    if (!listed.any((t) => t['id'] == id)) {
      listed = [...listed, {'id': id, 'title': s.title}];
    }
    _notify();
  }

  void _onExit(Map<String, dynamic> m) {
    final s = sessions[m['terminalId']];
    if (s == null) return;
    s.exited = true;
    s.exitCode = m['exitCode'] is int ? m['exitCode'] as int : null;
    s.terminal.write('\r\n\x1b[2m[${s.exitCode == null ? 'Closed' : 'Exited with code ${s.exitCode}'}]\x1b[0m\r\n');
    listed = listed.where((t) => t['id'] != s.id).toList();
    _notify();
  }

  void select(String id) {
    if (sessions[id] == null || sessions[id]!.exited) {
      open(id);
    } else {
      currentId = id;
      onShown?.call(id);
      _notify();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _renew?.cancel();
    _inputTimer?.cancel();
    _resizeTimer?.cancel();
    super.dispose();
  }
}
