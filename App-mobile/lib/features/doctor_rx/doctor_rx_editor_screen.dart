import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_tts/flutter_tts.dart';
import 'package:permission_handler/permission_handler.dart';
import 'package:go_router/go_router.dart';
import 'package:path_provider/path_provider.dart';
import 'package:share_plus/share_plus.dart';
import 'package:speech_to_text/speech_to_text.dart';
import 'package:saha_sante/core/api/api_client.dart';
import 'package:saha_sante/core/l10n/app_locale.dart';
import 'package:saha_sante/core/theme/app_colors.dart';
import 'package:saha_sante/core/theme/app_theme.dart';
import 'package:saha_sante/features/doctor_rx/doctor_rx_api.dart';
import 'package:saha_sante/features/spaces/space_widgets.dart';

const Color _paper = Color(0xFFFDFBF5);
const Color _ink = Color(0xFF072B26);
const Color _emerald = Color(0xFF047857);
const Color _muted = Color(0xFF5F7F76);
const Color _rule = Color(0xFFB9CEC6);

class _RxItem {
  final medicine = TextEditingController();
  final dosage = TextEditingController();
  final form = TextEditingController();
  final quantity = TextEditingController();
  final posology = TextEditingController();
  final frequency = TextEditingController();
  final duration = TextEditingController();
  final route = TextEditingController();
  final instructions = TextEditingController();

  Map<String, dynamic> toJson() => {
        'medicineName': medicine.text.trim(),
        'dosage': dosage.text.trim(),
        'form': form.text.trim(),
        'quantity': quantity.text.trim(),
        'posology': posology.text.trim(),
        'frequency': frequency.text.trim(),
        'duration': duration.text.trim(),
        'route': route.text.trim(),
        'instructions': instructions.text.trim(),
      };

  void apply(Map<String, dynamic> json) {
    medicine.text = '${json['medicine_name'] ?? json['medicineName'] ?? ''}';
    dosage.text = '${json['dosage'] ?? ''}';
    form.text = '${json['form'] ?? ''}';
    quantity.text = '${json['quantity'] ?? ''}';
    posology.text = '${json['posology'] ?? ''}';
    frequency.text = '${json['frequency'] ?? ''}';
    duration.text = '${json['duration'] ?? ''}';
    route.text = '${json['route'] ?? ''}';
    instructions.text = '${json['instructions'] ?? ''}';
  }

  void dispose() {
    for (final c in [
      medicine,
      dosage,
      form,
      quantity,
      posology,
      frequency,
      duration,
      route,
      instructions,
    ]) {
      c.dispose();
    }
  }
}

/// Éditeur natif : rédaction, signature par mot de passe, envoi, PDF et QR.
class DoctorRxEditorScreen extends StatefulWidget {
  const DoctorRxEditorScreen({super.key});

  @override
  State<DoctorRxEditorScreen> createState() => _DoctorRxEditorScreenState();
}

class _DoctorRxEditorScreenState extends State<DoctorRxEditorScreen> {
  final _diagnosis = TextEditingController();
  final _reason = TextEditingController();
  final _observations = TextEditingController();
  final _advice = TextEditingController();
  late final TextEditingController _dateController;
  final List<_RxItem> _items = [_RxItem()];
  final List<bool> _itemDetails = [false];
  final List<Map<String, dynamic>> _templates = [];
  final Map<String, String> _fieldErrors = {};
  final FocusNode _patientFocus = FocusNode();
  final FocusNode _medicineFocus = FocusNode();
  final FocusNode _identityFocus = FocusNode();
  final SpeechToText _speech = SpeechToText();
  final FlutterTts _helpTts = FlutterTts();

  Timer? _autosaveTimer;
  bool _speechReady = false;
  bool _savingSilent = false;
  bool _helpSpeaking = false;
  String? _dictatingField;
  String? _savedAt;

  String _patientId = '';
  String? _rxId;
  String _status = '';
  String _number = '';
  bool _identity = false;
  bool _loading = true;
  bool _busy = false;
  String? _error;
  Map<String, dynamic> _patient = const {};
  String _date = DateTime.now().toString().slice(10);

  @override
  void initState() {
    super.initState();
    _dateController = TextEditingController(text: _date);
    _load();
    unawaited(_loadTemplates());
    unawaited(_initSpeech());
    _helpTts.setCompletionHandler(() {
      if (mounted) setState(() => _helpSpeaking = false);
    });
  }

  @override
  void dispose() {
    _autosaveTimer?.cancel();
    _patientFocus.dispose();
    _medicineFocus.dispose();
    _identityFocus.dispose();
    unawaited(_speech.stop());
    unawaited(_helpTts.stop());
    _dateController.dispose();
    _diagnosis.dispose();
    _reason.dispose();
    _observations.dispose();
    _advice.dispose();
    for (final item in _items) {
      item.dispose();
    }
    super.dispose();
  }

  Future<void> _load() async {
    try {
      final extra = GoRouterState.of(context).extra;
      final map = extra is Map ? Map<String, dynamic>.from(extra) : <String, dynamic>{};
      _patientId = '${map['patientId'] ?? ''}';
      _rxId = map['rxId'] as String?;
      if (_rxId != null) {
        final rx = await DoctorRxApi.getPrescription(_rxId!);
        if (!mounted) return;
        _applyRx(rx);
      } else if (map['patient'] is Map) {
        _patient = Map<String, dynamic>.from(map['patient'] as Map);
      } else {
        final p = await DoctorRxApi.getPatient(_patientId);
        if (!mounted) return;
        _patient = p;
      }
      if (!mounted) return;
      setState(() => _loading = false);
    } on ApiException catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.message;
        _loading = false;
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  void _applyRx(Map<String, dynamic> rx) {
    _status = '${rx['status'] ?? 'draft'}';
    _number = '${rx['number'] ?? ''}';
    _date = '${rx['consultation_date'] ?? _date}'.slice(10);
    _dateController.text = _date;
    _diagnosis.text = '${rx['diagnosis'] ?? ''}';
    _reason.text = '${rx['reason'] ?? ''}';
    _observations.text = '${rx['observations'] ?? ''}';
    _advice.text = '${rx['advice'] ?? ''}';
    _identity = rx['identity_verified'] == true;
    _patient = {
      'id': rx['patient_id'],
      'fullName': rx['patient_name'],
      'email': rx['patient_email'],
      'phone': rx['patient_phone'],
      'sahaCode': rx['sahaCode'],
    };
    final items = ((rx['items'] as List?) ?? const []).cast<Map<String, dynamic>>();
    if (items.isNotEmpty) {
      for (final item in _items) {
        item.dispose();
      }
      _items.clear();
      _itemDetails.clear();
      for (final item in items) {
        final form = _RxItem()..apply(item);
        _items.add(form);
        _itemDetails.add(false);
      }
    }
  }

  Future<void> _initSpeech() async {
    try {
      _speechReady = await _speech.initialize(
        onError: (_) {
          if (mounted) setState(() => _dictatingField = null);
        },
      );
    } catch (_) {
      _speechReady = false;
    }
  }

  Future<void> _loadTemplates() async {
    try {
      final rows = await DoctorRxApi.templates();
      if (!mounted) return;
      setState(() {
        _templates
          ..clear()
          ..addAll(rows.take(3));
      });
    } catch (_) {
      // Les modèles sont un confort : l'éditeur reste utilisable sans eux.
    }
  }

  void _applyTemplate(Map<String, dynamic> template) {
    _diagnosis.text = '${template['diagnosis'] ?? ''}';
    _advice.text = '${template['advice'] ?? ''}';
    final raw = ((template['items'] as List?) ?? const []).cast<Map<String, dynamic>>();
    if (raw.isNotEmpty) {
      for (final item in _items) {
        item.dispose();
      }
      _items.clear();
      _itemDetails.clear();
      for (final row in raw) {
        _items.add(_RxItem()..apply(row));
        _itemDetails.add(false);
      }
    }
    _fieldErrors.clear();
    _scheduleAutosave();
    showSnack(context, 'Modèle « ${template['name']} » chargé.');
  }

  void _scheduleAutosave() {
    if (_locked) return;
    _autosaveTimer?.cancel();
    _autosaveTimer = Timer(const Duration(milliseconds: 1400), () {
      unawaited(_silentSave());
    });
  }

  Future<void> _silentSave() async {
    if (_locked || _savingSilent || !mounted) return;
    if (_patientId.isEmpty ||
        !_items.any((i) => i.medicine.text.trim().isNotEmpty)) {
      return;
    }
    _savingSilent = true;
    try {
      final saved = await DoctorRxApi.save(_payload);
      if (!mounted) return;
      setState(() {
        _rxId = saved['id'] as String? ?? _rxId;
        _number = '${saved['number'] ?? _number}';
        _status = 'draft';
        _savedAt = TimeOfDay.now().format(context);
      });
    } catch (_) {
      // Sauvegarde silencieuse : on ne perturbe pas la saisie.
    } finally {
      _savingSilent = false;
    }
  }

  bool _validate({required bool forSign}) {
    _fieldErrors.clear();
    if (_patientId.isEmpty) _fieldErrors['patient'] = L10n.c('erx.noPatient');
    if (!_items.any((i) => i.medicine.text.trim().isNotEmpty)) {
      _fieldErrors['medicine'] = L10n.c('erx.medicineRequired');
    }
    if (forSign && !_identity) {
      _fieldErrors['identity'] = L10n.c('erx.identityRequired');
    }
    setState(() {});
    if (_fieldErrors.isEmpty) return true;
    final first = _fieldErrors.keys.first;
    final focus = first == 'patient'
        ? _patientFocus
        : first == 'medicine'
            ? _medicineFocus
            : _identityFocus;
    focus.requestFocus();
    showSnack(context, _fieldErrors[first]!, error: true);
    return false;
  }

  Future<void> _toggleDictation(String field) async {
    if (_dictatingField == field) {
      await _speech.stop();
      if (mounted) setState(() => _dictatingField = null);
      return;
    }
    if (!_speechReady || !_speech.isAvailable) {
      if (!mounted) return;
      showSnack(context, 'Dictée vocale indisponible sur cet appareil.', error: true);
      return;
    }
    var granted = await _speech.hasPermission;
    if (granted != true) {
      granted = (await Permission.microphone.request()).isGranted;
    }
    if (granted != true) {
      if (!mounted) return;
      showSnack(context, 'Autorisation du microphone refusée.', error: true);
      return;
    }
    setState(() => _dictatingField = field);
    await _speech.listen(
      onResult: (result) {
        final text = result.recognizedWords.trim();
        if (text.isEmpty || !mounted) return;
        setState(() {
          if (field == 'advice') {
            _advice.text = _advice.text.trim().isEmpty
                ? text
                : '${_advice.text.trim()} $text';
          } else {
            _observations.text = _observations.text.trim().isEmpty
                ? text
                : '${_observations.text.trim()} $text';
          }
        });
        _scheduleAutosave();
      },
      listenOptions: SpeechListenOptions(
        localeId: 'fr_FR',
        partialResults: false,
        listenMode: ListenMode.confirmation,
        cancelOnError: true,
      ),
    );
    if (mounted) setState(() => _dictatingField = null);
  }

  Future<void> _toggleHelp() async {
    if (_helpSpeaking) {
      await _helpTts.stop();
      if (mounted) setState(() => _helpSpeaking = false);
      return;
    }
    await _helpTts.setLanguage('fr-FR');
    await _helpTts.setSpeechRate(0.5);
    setState(() => _helpSpeaking = true);
    await _helpTts.speak(L10n.c('erx.stepsHelp'));
  }

  bool get _locked => _rxId != null && _status != 'draft';

  Future<void> _act(Future<void> Function() action) async {
    if (_busy) return;
    setState(() => _busy = true);
    try {
      await action();
    } on ApiException catch (e) {
      if (mounted) showSnack(context, e.message, error: true);
    } catch (e) {
      if (mounted) showSnack(context, '$e', error: true);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Map<String, dynamic> get _payload => {
        if (_rxId != null) 'id': _rxId,
        'patientId': _patientId,
        'consultationDate': _date,
        'diagnosis': _diagnosis.text.trim(),
        'reason': _reason.text.trim(),
        'observations': _observations.text.trim(),
        'advice': _advice.text.trim(),
        'identityVerified': _identity,
        'items': _items.map((i) => i.toJson()).toList(),
      };

  Future<void> _save() async {
    if (!_validate(forSign: false)) return;
    _autosaveTimer?.cancel();
    await _act(() async {
      final saved = await DoctorRxApi.save(_payload);
      if (!mounted) return;
      setState(() {
        _rxId = saved['id'] as String? ?? _rxId;
        _number = '${saved['number'] ?? _number}';
        _status = 'draft';
        _savedAt = TimeOfDay.now().format(context);
      });
      showSnack(context, L10n.c('erx.saveDraft'));
    });
  }

  Future<void> _sign() async {
    if (!_validate(forSign: true)) return;
    _autosaveTimer?.cancel();
    final controller = TextEditingController();
    final choice = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        backgroundColor: AppColors.surface,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
        title: Text(L10n.c('erx.signAndSend')),
        content: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            TextField(
              controller: controller,
              obscureText: true,
              autofocus: true,
              decoration: InputDecoration(
                labelText: L10n.c('erx.passwordSign'),
                prefixIcon: const Icon(Icons.lock_outline),
              ),
            ),
            const SizedBox(height: 10),
            Text(
              L10n.c('erx.sentOk'),
              style: TextStyle(fontSize: 11, color: AppColors.textSecondary),
            ),
          ],
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: Text(L10n.c('common.cancel')),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop('sign'),
            child: Text(L10n.c('erx.signOnly')),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop('send'),
            child: Text(L10n.c('erx.signAndSend')),
          ),
        ],
      ),
    );
    final password = controller.text;
    controller.dispose();
    if (choice == null || password.isEmpty || !mounted) return;
    await _act(() async {
      final saved = await DoctorRxApi.save(_payload);
      _rxId = saved['id'] as String? ?? _rxId;
      await DoctorRxApi.sign(_rxId!, password);
      if (!mounted) return;
      setState(() => _status = 'signed');
      if (choice == 'send') {
        await DoctorRxApi.send(_rxId!);
        if (!mounted) return;
        setState(() => _status = 'sent');
        showSnack(context, L10n.c('erx.sentOk'));
      } else {
        showSnack(context, L10n.c('erx.signedOk'));
      }
    });
  }

  Future<void> _send() async {
    await _act(() async {
      await DoctorRxApi.send(_rxId!);
      if (!mounted) return;
      setState(() => _status = 'sent');
      showSnack(context, L10n.c('erx.sentOk'));
    });
  }

  Future<void> _sharePdf() async {
    await _act(() async {
      final data = await DoctorRxApi.pdf(_rxId!);
      final dir = await getTemporaryDirectory();
      final filename = '${data['filename'] ?? 'ordonnance.pdf'}';
      final file = File('${dir.path}/$filename');
      await file.writeAsBytes(base64Decode('${data['base64'] ?? ''}'));
      await Share.shareXFiles(
        [XFile(file.path, mimeType: 'application/pdf')],
        subject: _number.isNotEmpty ? _number : L10n.c('erx.title'),
      );
    });
  }

  Future<void> _showQr() async {
    await _act(() async {
      final data = await DoctorRxApi.qr(_rxId!);
      if (!mounted) return;
      final bytes = base64Decode('${data['base64'] ?? ''}');
      showDialog(
        context: context,
        builder: (dialogContext) => AlertDialog(
          backgroundColor: AppColors.surface,
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(20)),
          title: Text(L10n.c('erx.qr')),
          content: SingleChildScrollView(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                Container(
                  color: Colors.white,
                  padding: const EdgeInsets.all(10),
                  child: Image.memory(bytes, width: 220, height: 220),
                ),
                const SizedBox(height: 12),
                Text(
                  L10n.c('erx.qrHint'),
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: 12, color: AppColors.textSecondary),
                ),
                const SizedBox(height: 10),
                SelectableText(
                  '${data['token'] ?? ''}',
                  style: const TextStyle(fontSize: 11, fontFamily: 'monospace'),
                ),
              ],
            ),
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.of(dialogContext).pop(),
              child: Text(L10n.c('common.close')),
            ),
          ],
        ),
      );
    });
  }

  Future<void> _pickDate() async {
    final now = DateTime.now();
    final initial = DateTime.tryParse(_date) ?? now;
    final picked = await showDatePicker(
      context: context,
      initialDate: initial,
      firstDate: DateTime(now.year - 2),
      lastDate: now,
    );
    if (picked == null || !mounted) return;
    setState(() {
      _date =
          '${picked.year.toString().padLeft(4, '0')}-${picked.month.toString().padLeft(2, '0')}-${picked.day.toString().padLeft(2, '0')}';
      _dateController.text = _date;
    });
    _scheduleAutosave();
  }

  @override
  Widget build(BuildContext context) {
    L10n.bind(context);
    final name = '${_patient['fullName'] ?? L10n.c('erx.patient')}';
    final details = [
      _patient['sahaCode'],
      _patient['email'],
      _patient['phone'],
    ].where((x) => x != null && '$x'.isNotEmpty).join(' • ');

    return Scaffold(
      backgroundColor: Colors.transparent,
      appBar: AppBar(
        backgroundColor: Colors.transparent,
        elevation: 0,
        title: Text(_number.isNotEmpty ? _number : L10n.c('erx.newRx')),
        actions: [
          IconButton(
            icon: Icon(_helpSpeaking ? Icons.volume_off : Icons.volume_up),
            tooltip: L10n.c('erx.voiceHelp'),
            onPressed: _toggleHelp,
          ),
          if (_rxId != null)
            IconButton(
              icon: const Icon(Icons.qr_code_2),
              tooltip: L10n.c('erx.qr'),
              onPressed: _showQr,
            ),
        ],
      ),
      body: Container(
        decoration: AppTheme.subtleGradient,
        child: SafeArea(
          child: _loading
              ? const Center(child: CircularProgressIndicator())
              : _error != null
                  ? errorView(_error!, _load)
                  : SingleChildScrollView(
                      padding: const EdgeInsets.fromLTRB(20, 8, 20, 32),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          if (!_locked && _templates.isNotEmpty) ...[
                            Text(
                              L10n.c('erx.templates').toUpperCase(),
                              style: const TextStyle(
                                fontSize: 10,
                                fontWeight: FontWeight.w800,
                                letterSpacing: 1.2,
                                color: _emerald,
                              ),
                            ),
                            const SizedBox(height: 6),
                            Wrap(
                              spacing: 8,
                              runSpacing: 6,
                              children: [
                                for (final template in _templates)
                                  ActionChip(
                                    avatar: const Icon(Icons.auto_stories_outlined, size: 16),
                                    label: Text('${template['name'] ?? ''}'),
                                    onPressed: () => _applyTemplate(template),
                                  ),
                              ],
                            ),
                            const SizedBox(height: 12),
                          ],
                          if (!_locked && _savedAt != null)
                            Padding(
                              padding: const EdgeInsets.only(bottom: 8),
                              child: Text(
                                '${L10n.c('erx.autoSaved')} · $_savedAt',
                                style: const TextStyle(fontSize: 11, color: _muted),
                              ),
                            ),
                          _paperSheet(
                            children: [
                              _paperHeader(number: _number),
                              _paperSectionTitle(L10n.c('erx.patient')),
                              Focus(
                                focusNode: _patientFocus,
                                child: _paperPatient(name: name, details: details),
                              ),
                              if (_fieldErrors['patient'] != null)
                                _inlineError(_fieldErrors['patient']!),
                              if (_status.isNotEmpty) ...[
                                const SizedBox(height: 10),
                                statusChip(
                                  _status == 'sent'
                                      ? L10n.c('erx.statusSent')
                                      : _status == 'signed'
                                          ? L10n.c('erx.statusSigned')
                                          : L10n.c('erx.statusDraft'),
                                  _status == 'sent' ? AppColors.success : AppColors.primaryLight,
                                ),
                              ],
                              const SizedBox(height: 14),
                              _paperField(
                                L10n.c('erx.consultDate'),
                                _dateController,
                                readOnly: true,
                                onTap: _locked ? null : _pickDate,
                                suffix: const Icon(Icons.calendar_today_outlined, size: 17),
                              ),
                              _paperField(L10n.c('erx.diagnosis'), _diagnosis, readOnly: _locked),
                              _paperField(
                                L10n.c('erx.reason'),
                                _reason,
                                readOnly: _locked,
                                maxLines: 2,
                              ),
                              const SizedBox(height: 10),
                              _paperSectionTitle(L10n.c('erx.medicine')),
                              if (_fieldErrors['medicine'] != null)
                                _inlineError(_fieldErrors['medicine']!),
                              ...List.generate(_items.length, (index) {
                                return _paperItem(_items[index], index);
                              }),
                              if (!_locked)
                                Padding(
                                  padding: const EdgeInsets.symmetric(vertical: 6),
                                  child: TextButton.icon(
                                    onPressed: () => setState(() {
                                      _items.add(_RxItem());
                                      _itemDetails.add(false);
                                      _scheduleAutosave();
                                    }),
                                    icon: const Icon(Icons.add, size: 17),
                                    label: Text(L10n.c('erx.addMedicine')),
                                  ),
                                ),
                              const SizedBox(height: 6),
                              _paperSectionTitle(L10n.c('erx.observations')),
                              _paperField(
                                L10n.c('erx.observations'),
                                _observations,
                                readOnly: _locked,
                                maxLines: 3,
                                suffix: _locked ? null : _dictationButton('observations'),
                              ),
                              _paperSectionTitle(L10n.c('erx.advice')),
                              _paperField(
                                L10n.c('erx.advice'),
                                _advice,
                                readOnly: _locked,
                                maxLines: 3,
                                suffix: _locked ? null : _dictationButton('advice'),
                              ),
                              const SizedBox(height: 8),
                              CheckboxListTile.adaptive(
                                value: _identity,
                                focusNode: _identityFocus,
                                onChanged: _locked
                                    ? null
                                    : (v) {
                                        setState(() => _identity = v ?? false);
                                        _scheduleAutosave();
                                      },
                                title: Text(
                                  L10n.c('erx.identity'),
                                  style: const TextStyle(fontSize: 12, color: _ink),
                                ),
                                controlAffinity: ListTileControlAffinity.leading,
                                contentPadding: EdgeInsets.zero,
                              ),
                              if (_fieldErrors['identity'] != null)
                                 _inlineError(_fieldErrors['identity']!),
                               _paperSignature(),
                            ],
                          ),
                          const SizedBox(height: 12),
                          if (!_locked) ...[
                            actionButton(
                              L10n.c('erx.signAndSend'),
                              _busy ? null : _sign,
                              icon: Icons.send_outlined,
                            ),
                            const SizedBox(height: 8),
                            actionButton(
                              L10n.c('erx.saveDraft'),
                              _busy ? null : _save,
                              icon: Icons.save_outlined,
                              color: AppColors.surface,
                            ),
                          ],
                          if (_status == 'signed' && !_busy) ...[
                            const SizedBox(height: 10),
                            actionButton(
                              L10n.c('erx.send'),
                              _busy ? null : _send,
                              icon: Icons.send_outlined,
                            ),
                          ],
                          if (_rxId != null) ...[
                            const SizedBox(height: 10),
                            actionButton(
                              L10n.c('erx.pdf'),
                              _busy ? null : _sharePdf,
                              icon: Icons.share_outlined,
                              color: AppColors.accent,
                            ),
                          ],
                        ],
                      ),
                    ),
        ),
      ),
    );
  }

  Widget _paperSheet({required List<Widget> children}) {
    return Container(
      width: double.infinity,
      margin: const EdgeInsets.only(bottom: 12),
      decoration: BoxDecoration(
        color: _paper,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: const Color(0xFFDFE9E4)),
        boxShadow: const [
          BoxShadow(
            color: Color(0x33041E1A),
            blurRadius: 32,
            offset: Offset(0, 16),
          ),
        ],
      ),
      child: Stack(
        children: [
          Positioned(
            left: 26,
            top: 0,
            bottom: 0,
            width: 1,
            child: Container(color: const Color(0x2AB04A4A)),
          ),
          Padding(
            padding: const EdgeInsets.fromLTRB(38, 20, 20, 22),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: children,
            ),
          ),
        ],
      ),
    );
  }

  Widget _paperHeader({required String number}) {
    return Column(
      children: [
        Text(
          'ORDONNANCE',
          textAlign: TextAlign.center,
          style: const TextStyle(
            fontSize: 22,
            fontWeight: FontWeight.w800,
            letterSpacing: 3,
            color: _ink,
          ),
        ),
        const SizedBox(height: 4),
        Text(
          'SAHA SANTÉ · BAMAKO, MALI · ${number.isEmpty ? 'ORD-APERÇU' : number}',
          textAlign: TextAlign.center,
          style: const TextStyle(
            fontSize: 9,
            fontWeight: FontWeight.w700,
            letterSpacing: 1.2,
            color: _emerald,
          ),
        ),
        const SizedBox(height: 10),
        const Divider(color: _rule, height: 1),
      ],
    );
  }

  Widget _paperPatient({required String name, required String details}) {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 10),
      decoration: const BoxDecoration(
        border: Border(bottom: BorderSide(color: _rule)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Text(name, style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w700, color: _ink)),
          if (details.isNotEmpty) ...[
            const SizedBox(height: 3),
            Text(details, style: const TextStyle(fontSize: 11, color: _muted)),
          ],
        ],
      ),
    );
  }

  Widget _paperSectionTitle(String label) {
    return Padding(
      padding: const EdgeInsets.only(top: 14, bottom: 5),
      child: Text(
        label.toUpperCase(),
        style: const TextStyle(
          fontSize: 10,
          fontWeight: FontWeight.w800,
          letterSpacing: 1.4,
          color: _emerald,
        ),
      ),
    );
  }

  Widget _paperField(
    String label,
    TextEditingController controller, {
    bool readOnly = false,
    int maxLines = 1,
    VoidCallback? onTap,
    Widget? suffix,
    FocusNode? focus,
    String? error,
  }) {
    return Container(
      decoration: BoxDecoration(
        border: Border(
          bottom: BorderSide(color: error != null ? Colors.red.shade700 : _rule),
        ),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: 88,
                child: Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: Text(
                    label.toUpperCase(),
                    style: const TextStyle(
                      fontSize: 9,
                      fontWeight: FontWeight.w800,
                      letterSpacing: 0.8,
                      color: _emerald,
                    ),
                  ),
                ),
              ),
              Expanded(
                child: TextField(
                  controller: controller,
                  focusNode: focus,
                  readOnly: readOnly,
                  onTap: onTap,
                  onChanged: readOnly ? null : (_) => _scheduleAutosave(),
                  maxLines: maxLines,
                  style: const TextStyle(fontSize: 13, color: _ink, height: 1.35),
                  decoration: InputDecoration(
                    hintText: label,
                    hintStyle: const TextStyle(
                      color: Color(0xFFA7B7B2),
                      fontStyle: FontStyle.italic,
                    ),
                    suffixIcon: suffix,
                    border: InputBorder.none,
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(vertical: 8),
                  ),
                ),
              ),
            ],
          ),
          if (error != null) _inlineError(error),
        ],
      ),
    );
  }

  Widget _inlineError(String message) {
    return Padding(
      padding: const EdgeInsets.only(top: 4, left: 88),
      child: Text(
        message,
        style: TextStyle(fontSize: 10, color: Colors.red.shade700),
      ),
    );
  }

  Widget _dictationButton(String field) {
    final active = _dictatingField == field;
    return IconButton(
      icon: Icon(
        active ? Icons.mic_off : Icons.mic_none,
        size: 18,
        color: active ? Colors.red.shade700 : _emerald,
      ),
      tooltip: active ? L10n.c('erx.stopDictation') : L10n.c('erx.dictate'),
      onPressed: () => _toggleDictation(field),
    );
  }

  Widget _paperItem(_RxItem item, int index) {
    return Container(
      padding: const EdgeInsets.symmetric(vertical: 8),
      decoration: const BoxDecoration(
        border: Border(bottom: BorderSide(color: _rule)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              Container(
                width: 19,
                height: 19,
                decoration: const BoxDecoration(
                  color: Color(0xFFE2F7EE),
                  shape: BoxShape.circle,
                ),
                child: Center(
                  child: Text(
                    '${index + 1}',
                    style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: _emerald),
                  ),
                ),
              ),
              const SizedBox(width: 6),
              Text(
                '${L10n.c('erx.medicine')} ${index + 1}',
                style: const TextStyle(fontSize: 10, fontWeight: FontWeight.w700, color: _muted),
              ),
              if (!_locked && _items.length > 1) ...[
                const Spacer(),
                IconButton(
                  icon: const Icon(Icons.delete_outline, size: 17, color: Color(0xFF9B6B6B)),
                  onPressed: () {
                    item.dispose();
                    setState(() {
                      _items.removeAt(index);
                      _itemDetails.removeAt(index);
                      _scheduleAutosave();
                    });
                  },
                ),
              ],
            ],
          ),
          const SizedBox(height: 4),
          _paperField(
            L10n.c('erx.medicine'),
            item.medicine,
            readOnly: _locked,
            focus: index == 0 ? _medicineFocus : null,
            error: index == 0 ? _fieldErrors['medicine'] : null,
          ),
          _paperField(L10n.c('erx.posology'), item.posology, readOnly: _locked),
          if (!_locked)
            Align(
              alignment: Alignment.centerLeft,
              child: TextButton.icon(
                onPressed: () => setState(
                  () => _itemDetails[index] = !_itemDetails[index],
                ),
                icon: Icon(
                  _itemDetails[index] ? Icons.expand_less : Icons.expand_more,
                  size: 16,
                ),
                label: Text(
                  L10n.c('erx.details'),
                  style: const TextStyle(fontSize: 11),
                ),
              ),
            ),
          if (_itemDetails[index]) ...[
            _paperField(L10n.c('erx.dosage'), item.dosage, readOnly: _locked),
            _paperField(L10n.c('erx.form'), item.form, readOnly: _locked),
            _paperField(L10n.c('erx.quantity'), item.quantity, readOnly: _locked),
            _paperField(L10n.c('erx.frequency'), item.frequency, readOnly: _locked),
            _paperField(L10n.c('erx.duration'), item.duration, readOnly: _locked),
            _paperField(L10n.c('erx.route'), item.route, readOnly: _locked),
            _paperField(L10n.c('erx.instructions'), item.instructions, readOnly: _locked),
          ],
        ],
      ),
    );
  }

  Widget _paperSignature() {
    return Padding(
      padding: const EdgeInsets.only(top: 16),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          const Divider(color: _rule, height: 1),
          const SizedBox(height: 10),
          const Text(
            'SIGNATURE DU PRATICIEN',
            style: TextStyle(fontSize: 9, fontWeight: FontWeight.w800, letterSpacing: 1.2, color: _muted),
          ),
          const SizedBox(height: 4),
          Text(
            'Fait à Bamako, le $_date',
            style: const TextStyle(fontSize: 9, color: _muted),
          ),
        ],
      ),
    );
  }
}

extension on String {
  String slice(int end) => length <= end ? this : substring(0, end);
}
