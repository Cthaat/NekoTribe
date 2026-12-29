import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';

import '../../../core/network/api_client.dart';
import '../../realtime/data/realtime_service.dart'
    show realtimeUserIdFromAccessToken;

const billingSandboxEnabled = bool.fromEnvironment(
  'NEKOTRIBE_BILLING_SANDBOX_ENABLED',
  defaultValue: false,
);

typedef SandboxInvoice = ({String maskedReference, DateTime issuedAt});

class SandboxSubscription {
  const SandboxSubscription._(
    this.status,
    this._order,
    this.plan,
    this.free,
    this.pro,
    this.windowSeconds,
    this.periodDays,
    this.start,
    this.end,
    this.invoices,
  );

  final String status;
  final String? _order;
  final String plan;
  final int free, pro, windowSeconds, periodDays;
  final DateTime? start, end;
  final List<SandboxInvoice> invoices;

  bool get canCancel => status == 'active' && plan == 'Pro';
  static final _id = RegExp(
    r'^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
  );
  static final _reference = RegExp(r'^SB-[0-9a-f]{8}$');
  static const statuses = {
    'pending_payment',
    'active',
    'past_due',
    'cancel_at_period_end',
    'canceled',
    'expired',
  };

  static DateTime? _date(Object? value) =>
      value is int && value > 0 && value <= 253402300799999
      ? DateTime.fromMillisecondsSinceEpoch(value, isUtc: true)
      : null;

  // Only accept the sandbox projection. Never retain extra payment fields.
  static SandboxSubscription? parse(Object? body) {
    if (body case {
      'sandbox': true,
      'periodDays': int days,
      'plans': {'Free': int free, 'Pro': int pro},
      'order': final order,
      'quota': {'plan': String plan, 'windowSeconds': int window, 'byok': true},
      'invoices': List rows,
    }) {
      if (days <= 0 ||
          free < 0 ||
          pro < free ||
          window <= 0 ||
          !{'Free', 'Pro'}.contains(plan)) {
        return null;
      }
      String status = 'none';
      String? orderId;
      DateTime? start, end;
      if (order != null) {
        if (order case {
          'id': String id,
          'status': String state,
          'periodStart': final from,
          'periodEnd': final to,
        }) {
          if (!_id.hasMatch(id) || !statuses.contains(state)) return null;
          orderId = id;
          status = state;
          start = _date(from);
          end = _date(to);
          if (from != null ||
              to != null ||
              state == 'active' ||
              state == 'cancel_at_period_end') {
            if (start == null || end == null || !end.isAfter(start)) {
              return null;
            }
          }
        } else {
          return null;
        }
      }
      if ((plan == 'Pro') !=
          (status == 'active' || status == 'cancel_at_period_end')) {
        return null;
      }
      final invoices = <SandboxInvoice>[];
      for (final row in rows) {
        if (row case {
          'amount': 0,
          'reference': String ref,
          'issuedAt': final time,
        }) {
          final issuedAt = _date(time);
          if (!_reference.hasMatch(ref) || issuedAt == null) return null;
          invoices.add((
            maskedReference: 'SB-••••${ref.substring(7)}',
            issuedAt: issuedAt,
          ));
        } else {
          return null;
        }
      }
      return SandboxSubscription._(
        status,
        orderId,
        plan,
        free,
        pro,
        window,
        days,
        start,
        end,
        List.unmodifiable(invoices),
      );
    }
    return null;
  }
}

/// Shared by the Pro and billing routes while either is visible.
class BillingSandboxController extends ChangeNotifier {
  BillingSandboxController(this._client) {
    _unsubscribe = _client.tokenStore.listenSessionChanges(_sessionChanged);
    refresh();
  }
  final ApiClient _client;
  late final VoidCallback _unsubscribe;
  CancelToken? _request;
  SandboxSubscription? _value;
  SandboxSubscription? get value => _value;
  bool get busy => _request != null;
  bool _disposed = false;

  void _sessionChanged() {
    _request?.cancel();
    _request = null;
    _value = null;
    notifyListeners();
    refresh();
  }

  @override
  void dispose() {
    _disposed = true;
    _unsubscribe();
    _request?.cancel();
    super.dispose();
  }

  Future<void> refresh() => _load();

  Future<void> cancelRenewal(SandboxSubscription shown) async {
    if (identical(shown, _value) && shown.canCancel) {
      await _load(order: shown._order);
    }
  }

  Future<void> _load({String? order}) async {
    final tokens = _client.tokenStore;
    if (!billingSandboxEnabled ||
        _disposed ||
        busy ||
        tokens.isSessionChanging) {
      return;
    }
    final revision = tokens.revision;
    final request = _request = CancelToken();
    bool current() =>
        !_disposed &&
        identical(_request, request) &&
        tokens.revision == revision &&
        !tokens.isSessionChanging;
    if (_value != null) notifyListeners();
    SandboxSubscription? next;
    try {
      final pair = await tokens.read();
      if (pair == null || !current()) return;
      final account = realtimeUserIdFromAccessToken(pair.accessToken);
      if (account == null) return;
      // This optional endpoint returns a plain object outside the v2 envelope.
      final response = await _client.raw.request<Object?>(
        order == null
            ? '/api/billing/sandbox/status'
            : '/api/billing/sandbox/cancel',
        cancelToken: request,
        options: Options(
          method: order == null ? 'GET' : 'POST',
          followRedirects: false,
          headers: {
            'x-neko-billing-account': '$account',
            if (order != null) 'x-neko-billing-order': order,
          },
        ),
      );
      if (current() && response.statusCode == 200) {
        next = SandboxSubscription.parse(response.data);
      }
    } on Exception {
      // An unsupported or unreachable sandbox must not affect live usage.
    } finally {
      if (current()) {
        _value = next;
        _request = null;
        notifyListeners();
      }
    }
  }
}
