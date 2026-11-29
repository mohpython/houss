import 'dart:async';

import 'package:flutter/material.dart';
import 'package:go_router/go_router.dart';
import 'package:mobile_scanner/mobile_scanner.dart';
import 'package:saha_sante/core/l10n/app_locale.dart';

/// Scan natif du QR code d'un patient SAHA (code SAHA-XXXXXXXX).
/// Renvoie la valeur brute lue pour recherche côté serveur.
class DoctorRxPatientScanScreen extends StatefulWidget {
  const DoctorRxPatientScanScreen({super.key});

  @override
  State<DoctorRxPatientScanScreen> createState() => _DoctorRxPatientScanScreenState();
}

class _DoctorRxPatientScanScreenState extends State<DoctorRxPatientScanScreen>
    with WidgetsBindingObserver {
  late final MobileScannerController _controller = MobileScannerController(
    formats: const [BarcodeFormat.qrCode],
    detectionSpeed: DetectionSpeed.noDuplicates,
  )..addListener(_onControllerChanged);

  bool _handling = false;
  bool _cameraDenied = false;
  String? _error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (!mounted) return;
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached ||
        state == AppLifecycleState.hidden) {
      unawaited(_controller.stop());
      return;
    }
    if (state == AppLifecycleState.resumed &&
        !_handling &&
        _error == null &&
        !_cameraDenied) {
      unawaited(_controller.start());
    }
  }

  void _onControllerChanged() {
    final error = _controller.value.error;
    if (error?.errorCode != MobileScannerErrorCode.permissionDenied) return;
    if (_cameraDenied || !mounted) return;
    setState(() {
      _cameraDenied = true;
      _error = L10n.c('scan.cameraDenied');
      _handling = false;
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _controller.removeListener(_onControllerChanged);
    _controller.dispose();
    super.dispose();
  }

  void _onDetect(BarcodeCapture capture) {
    unawaited(_handleCapture(capture));
  }

  Future<void> _handleCapture(BarcodeCapture capture) async {
    if (_handling || _cameraDenied || !mounted || capture.barcodes.isEmpty) return;
    final barcode = capture.barcodes.first;
    final raw = barcode.displayValue ?? barcode.rawValue;
    if (raw == null || raw.trim().isEmpty) return;
    setState(() => _handling = true);
    await _controller.stop();
    if (mounted) context.pop(raw.trim());
  }

  Widget _errorView(BuildContext context, MobileScannerException error) {
    final denied = error.errorCode == MobileScannerErrorCode.permissionDenied;
    return ColoredBox(
      color: Colors.black,
      child: Center(
        child: Padding(
          padding: const EdgeInsets.all(28),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              Icon(
                denied ? Icons.no_photography_outlined : Icons.error_outline,
                color: Colors.white70,
                size: 44,
              ),
              const SizedBox(height: 12),
              Text(
                denied ? L10n.c('scan.cameraDenied') : L10n.c('api.unexpected'),
                textAlign: TextAlign.center,
                style: const TextStyle(color: Colors.white, fontSize: 14),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    L10n.bind(context);
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        fit: StackFit.expand,
        children: [
          LayoutBuilder(
            builder: (context, constraints) {
              final size = constraints.biggest;
              final side =
                  (size.width < size.height ? size.width : size.height) * 0.72;
              final scanWindow = Rect.fromCenter(
                center: size.center(Offset.zero),
                width: side,
                height: side,
              );
              return MobileScanner(
                controller: _controller,
                scanWindow: scanWindow,
                scanWindowUpdateThreshold: 4,
                onDetect: _onDetect,
                errorBuilder: _errorView,
                overlayBuilder: (_, __) => ScanWindowOverlay(
                  controller: _controller,
                  scanWindow: scanWindow,
                  borderRadius: BorderRadius.circular(18),
                  borderWidth: 3,
                  color: const Color(0x99000000),
                ),
              );
            },
          ),
          SafeArea(
            child: Column(
              children: [
                Row(
                  children: [
                    IconButton(
                      onPressed: () => context.pop(),
                      icon: const Icon(Icons.arrow_back, color: Colors.white),
                    ),
                    const SizedBox(width: 4),
                    Expanded(
                      child: Text(
                        'Scanner le QR patient',
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                        ),
                      ),
                    ),
                  ],
                ),
                if (_error != null)
                  Container(
                    margin: const EdgeInsets.symmetric(horizontal: 20),
                    padding: const EdgeInsets.all(12),
                    decoration: BoxDecoration(
                      color: const Color(0x33B00020),
                      borderRadius: BorderRadius.circular(12),
                    ),
                    child: Text(
                      _error!,
                      textAlign: TextAlign.center,
                      style: const TextStyle(color: Colors.white, fontSize: 12),
                    ),
                  ),
                const Spacer(),
                Container(
                  margin: const EdgeInsets.only(bottom: 34),
                  padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 10),
                  decoration: BoxDecoration(
                    color: const Color(0x99000000),
                    borderRadius: BorderRadius.circular(999),
                  ),
                  child: const Text(
                    'Placez le QR code du patient dans le cadre',
                    style: TextStyle(color: Colors.white, fontSize: 12),
                    textAlign: TextAlign.center,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}
