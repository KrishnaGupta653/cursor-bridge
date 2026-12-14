import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../models/connection_models.dart';

class AppSettings extends ChangeNotifier {
  static final AppSettings _instance = AppSettings._internal();
  factory AppSettings() => _instance;
  AppSettings._internal();

  // Preference keys (an old 'theme_mode' value may still be saved; the app is dark-only and ignores it)
  static const String _keyShowHistory = 'show_history';
  static const String _keyDefaultAgentMode = 'default_agent_mode';
  static const String _keyConnectionHistory = 'connection_history';
  static const String _keyNotifyChats = 'notify_chats';
  static const String _keySidebarWidth = 'sidebar_width';
  static const String _keyTerminalFontSize = 'terminal_font_size';
  static const String _keyLastCliChat = 'last_cli_chat';
  static const String _keyClassicCliView = 'classic_cli_view';
  static const String _keyLastAgentsChat = 'last_agents_chat';
  static const String _keyLastTab = 'last_tab';
  static const String _keyLastTerminal = 'last_terminal';

  // Maximum number of history entries
  static const int _maxHistoryCount = 5;

  // Current values
  bool _showHistory = false; // hidden by default
  String _defaultAgentMode = 'auto';
  List<ConnectionHistoryItem> _connectionHistory = [];
  bool _notifyChats = false;
  double? _sidebarWidth;
  double? _terminalFontSize;
  String? _lastCliChatId;
  String? _lastAgentsChatId;
  String? _lastTab;
  String? _lastTerminalId;
  bool _classicCliView = false;

  // getters
  bool get showHistory => _showHistory;
  String get defaultAgentMode => _defaultAgentMode;

  /// Browser notifications when a chat finishes or needs approval while the tab is hidden.
  bool get notifyChats => _notifyChats;

  /// The Agents sidebar's width on wide screens, once dragged.
  double? get sidebarWidth => _sidebarWidth;
  /// The Terminal tab's text size; null uses the default for the screen width.
  double? get terminalFontSize => _terminalFontSize;

  /// The Cursor CLI chat opened last, reopened on the next connect.
  String? get lastCliChatId => _lastCliChatId;

  /// The Agents window chat opened last, reopened on the next connect.
  String? get lastAgentsChatId => _lastAgentsChatId;

  /// The tab in use last: cdp (Agents), cli or term.
  String? get lastTab => _lastTab;

  /// The terminal shown last, shown again if it is still running.
  String? get lastTerminalId => _lastTerminalId;

  /// The CLI tab's original message-log screen instead of the chat view.
  bool get classicCliView => _classicCliView;
  List<ConnectionHistoryItem> get connectionHistory =>
      List.unmodifiable(_connectionHistory);

  // Load settings
  Future<void> load() async {
    final prefs = await SharedPreferences.getInstance();

    _showHistory = prefs.getBool(_keyShowHistory) ?? false;

    _defaultAgentMode = prefs.getString(_keyDefaultAgentMode) ?? 'auto';
    _notifyChats = prefs.getBool(_keyNotifyChats) ?? false;
    _sidebarWidth = prefs.getDouble(_keySidebarWidth);
    _terminalFontSize = prefs.getDouble(_keyTerminalFontSize);
    _lastCliChatId = prefs.getString(_keyLastCliChat);
    _lastAgentsChatId = prefs.getString(_keyLastAgentsChat);
    _lastTab = prefs.getString(_keyLastTab);
    _lastTerminalId = prefs.getString(_keyLastTerminal);
    _classicCliView = prefs.getBool(_keyClassicCliView) ?? false;

    final historyJson = prefs.getString(_keyConnectionHistory);
    if (historyJson != null && historyJson.isNotEmpty) {
      _connectionHistory = parseConnectionHistory(historyJson);
    }

    notifyListeners();
  }

  Future<void> setShowHistory(bool value) async {
    _showHistory = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_keyShowHistory, value);
    notifyListeners();
  }

  Future<void> setNotifyChats(bool value) async {
    _notifyChats = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_keyNotifyChats, value);
    notifyListeners();
  }

  Future<void> setTerminalFontSize(double value) async {
    _terminalFontSize = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setDouble(_keyTerminalFontSize, value);
  }

  Future<void> setSidebarWidth(double? value) async {
    _sidebarWidth = value;
    final prefs = await SharedPreferences.getInstance();
    if (value == null) {
      await prefs.remove(_keySidebarWidth);
    } else {
      await prefs.setDouble(_keySidebarWidth, value);
    }
  }

  Future<void> setLastCliChatId(String chatId) async {
    if (chatId == _lastCliChatId) return;
    _lastCliChatId = chatId;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLastCliChat, chatId);
  }

  Future<void> setLastAgentsChatId(String chatId) async {
    if (chatId == _lastAgentsChatId) return;
    _lastAgentsChatId = chatId;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLastAgentsChat, chatId);
  }

  Future<void> setLastTab(String tab) async {
    if (tab == _lastTab) return;
    _lastTab = tab;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLastTab, tab);
  }

  Future<void> setLastTerminalId(String id) async {
    if (id == _lastTerminalId) return;
    _lastTerminalId = id;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyLastTerminal, id);
  }

  Future<void> setClassicCliView(bool value) async {
    _classicCliView = value;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setBool(_keyClassicCliView, value);
    notifyListeners();
  }

  Future<void> setDefaultAgentMode(String mode) async {
    _defaultAgentMode = mode;
    final prefs = await SharedPreferences.getInstance();
    await prefs.setString(_keyDefaultAgentMode, mode);
    notifyListeners();
  }

  // Add to connection history
  Future<void> addConnectionHistory(ConnectionHistoryItem item) async {
    // Drop an existing entry for the same connection so it moves to the front
    _connectionHistory.removeWhere((h) => h.isSameConnection(item));

    _connectionHistory.insert(0, item);

    // Cap the list length
    if (_connectionHistory.length > _maxHistoryCount) {
      _connectionHistory = _connectionHistory.sublist(0, _maxHistoryCount);
    }

    await _saveConnectionHistory();
    notifyListeners();
  }

  Future<void> _saveConnectionHistory() async {
    final prefs = await SharedPreferences.getInstance();
    final historyJson =
        jsonEncode(_connectionHistory.map((h) => h.toJson()).toList());
    await prefs.setString(_keyConnectionHistory, historyJson);
  }

  // Remove one connection history entry
  Future<void> removeConnectionHistory(ConnectionHistoryItem item) async {
    _connectionHistory.removeWhere((h) => h.isSameConnection(item));
    await _saveConnectionHistory();
    notifyListeners();
  }

  // Clear all connection history
  Future<void> clearConnectionHistory() async {
    _connectionHistory.clear();
    await _saveConnectionHistory();
    notifyListeners();
  }
}
