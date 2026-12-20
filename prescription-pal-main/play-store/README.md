# SAHA Santé — Préparation Google Play Store

Dernière mise à jour : 20 décembre 2026.

## 1. Ce qui est prêt

| Élément | Fichier |
|---|---|
| Bundle Play Store (AAB signé) | `SAHA-Sante-1.0.0.aab` |
| APK universel de test | `SAHA-Sante-1.0.0-universal.apk` |
| Icône Play Store 512 × 512 | `icon-512.png` |
| Bannière Play Store 1024 × 500 | `feature-graphic-1024x500.png` |
| Captures téléphone 1080 × 1920 | `screenshots/phone-01-accueil.png`, `screenshots/phone-02-connexion.png` |
| Clé de signature (à sauvegarder) | `saha-upload.jks` + `keystore.properties` |

- **Package** : `ml.sahasantemali.app`
- **versionCode** : `1`
- **versionName** : `1.0.0`
- **minSdk** : 24 (Android 7.0)
- **targetSdk** : 36 (Android 16)
- **Signature** : clé `upload`, certificat `CN=SAHA Sante, O=SAHA Sante, L=Bamako, C=ML`
- **Empreinte SHA-256 du certificat** : `EA:CC:E1:D5:B4:07:9B:46:B2:15:C3:38:B1:D0:5E:9A:45:F0:23:85:D5:A8:6C:9D:0F:2C:39:C7:92:3B:EB:31`
- **SHA-256 de l'AAB** : `D15EBB9635FBC19F0CC97F03CD6FD5B8D296951A9B63A49AE6B04AD8BFF7D4D1`
- **SHA-256 de l'APK universel** : `F3D732515CECA3155C00F90EBE9F4409BE319BA8432DD41140383B941DEDE4E9`

L'AAB est signé (pas de signature debug) et vérifié avec `jarsigner`, `apksigner`,
`bundletool` et `zipalign -P 16` (compatibilité pages 16 Ko). Il contient les
ABI 32 et 64 bits.

## 2. Sauvegarde de la clé — CRITIQUE

Le fichier `saha-upload.jks` et le fichier `keystore.properties` vont ensemble.
Ils sont aussi copiés dans le projet :

- `android/keystore/saha-upload.jks`
- `android/keystore.properties` (ignoré par Git)

**Sauvegardez ces deux fichiers dans au moins deux endroits sûrs**
(coffre-fort de mots de passe, disque chiffré, clé USB gardée hors ligne).
Sans cette clé, vous ne pourrez plus envoyer de mise à jour avec la même
signature d'upload. Avec le Play App Signing de Google, une procédure de
réinitialisation de la clé d'upload existe, mais elle prend du temps.

Ne commitez jamais `*.jks`, `*.keystore` ni `keystore.properties`. Le
`.gitignore` du projet Android les exclut déjà.

## 3. Publier sur Play Console

1. Ouvrir <https://play.google.com/console> et créer l'application.
   - Nom : **SAHA Santé**
   - Langue par défaut : **Français**
   - Type : **Application**
   - Gratuite
   - Package : `ml.sahasantemali.app` (définitif, ne plus changer)
2. Activer **Play App Signing** (recommandé). La clé fournie ici est la clé
   d'upload ; Google gère la clé de signature finale.
3. Remplir **Fiche Play Store** :
   - Courte description (≤ 80 caractères) :
     `Scannez votre ordonnance, trouvez vos médicaments et suivez la livraison.`
   - Description complète : voir la section 4.
   - Icône : `icon-512.png`
   - Bannière : `feature-graphic-1024x500.png`
   - Captures : au moins 2 captures téléphone (fournies).
4. Remplir **Contenu de l'application** :
   - Politique de confidentialité : <https://sahasantemali.com/privacy>
   - Accès à l'application : **connexion requise**. Créer un compte de test
     (patient) et saisir email + mot de passe dans Play Console.
   - Publicités : **non**.
   - Notation du contenu : remplir le questionnaire (application médicale,
     pas de contenu violent/sexuel).
   - Public cible : **18 ans et plus** (la politique dit « pas destinée aux
     moins de 13 ans »).
   - Sécurité des données : voir la section 5.
   - Déclaration « Applications de santé » : à remplir si Play Console la
     demande (l'app traite des ordonnances et des données de santé).
5. **Tests** : créer une piste *Test interne*, uploader
   `SAHA-Sante-1.0.0.aab`, ajouter votre compte testeur, installer via le lien
   Play, puis vérifier :
   - ouverture de l'app et chargement de <https://sahasantemali.com> ;
   - connexion / inscription ;
   - scan d'une ordonnance (photo + PDF) ;
   - recherche de stock pharmacie ;
   - commande et suivi de livraison.
6. **Production** : promouvoir la version après validation.
   - Notes de version : `Première version de SAHA Santé : scan d'ordonnance,
     recherche de pharmacie et suivi de livraison.`

### Compte développeur personnel récent

Si le compte Play Console est un **compte personnel** créé récemment, Google
impose généralement un test fermé avec **12 testeurs pendant 14 jours**
avant l'accès à la production. Prévoyez ce délai. Un compte « organisation »
n'est pas soumis à cette règle.

## 4. Description Play Store (à copier)

**Titre** : `SAHA Santé`

**Courte description** :
`Scannez votre ordonnance, trouvez vos médicaments et suivez la livraison.`

**Description complète** :

```
SAHA Santé simplifie l'accès aux médicaments à Bamako et au Mali.

Prenez en photo votre ordonnance ou importez un PDF : notre IA lit les
médicaments, les dosages et la posologie, puis recherche la pharmacie
partenaire qui dispose de tout en stock.

FONCTIONNALITÉS
• Scan d'ordonnance papier, photo ou PDF
• Lecture assistée par IA : médicaments, dosage, posologie, durée
• Recherche de stock dans les pharmacies partenaires
• Réservation et commande auprès de la pharmacie
• Livraison à domicile et suivi en temps réel
• Historique de vos ordonnances et de vos commandes
• Espace pharmacie pour gérer le stock et les commandes
• Notifications pour le suivi de votre commande

POURQUOI SAHA SANTÉ
• Une seule pharmacie doit avoir tous les médicaments : pas de commande
  partielle surprise
• Vous validez l'analyse avant l'envoi
• Vos données de santé sont chiffrées et ne servent jamais à la publicité

SAHA Santé est un service de mise en relation avec des pharmacies et des
livreurs partenaires. Il ne remplace pas l'avis d'un médecin ou d'un
pharmacien. En cas d'urgence, contactez les services de santé compétents.

Contact : housseinifofana0091@gmail.com
Politique de confidentialité : https://sahasantemali.com/privacy
```

## 5. Sécurité des données (Data Safety) — aide-mémoire

À adapter aux réponses exactes du formulaire Play Console.

**Données collectées**
- Informations personnelles : email, nom, numéro de téléphone (si connexion
  par téléphone), rôle.
- Santé : photos/PDF d'ordonnances et médicaments extraits.
- Localisation : position approximative ou précise pour les pharmacies et la
  livraison.
- Photos : uniquement celles que l'utilisateur choisit d'envoyer.
- Identifiants d'appareil : jeton de notifications.

**Finalités** : fonctionnement de l'app, gestion du compte, traitement de la
commande, support.

**Partage** : pharmacie sélectionnée, livreur assigné, hébergeur, Google Maps,
fournisseur d'IA. Pas de vente de données.

**Sécurité** : chiffrement en transit (HTTPS) et au repos ; accès restreint.

**Suppression** : l'utilisateur peut demander la suppression de son compte et
de ses données via `housseinifofana0091@gmail.com` (voir la politique de
confidentialité). Play Console peut exiger une URL dédiée de suppression de
compte : si nécessaire, ajouter une page `/account-deletion` sur le site et
la déployer avant la soumission.

## 6. Points de vigilance avant soumission

1. **Application de type WebView** : l'app Capacitor charge le site
   `https://sahasantemali.com`. Google Play peut refuser une application
   considérée comme un simple site web (politique de fonctionnalité minimale).
   L'app embarque des plugins natifs, mais la valeur principale reste le site.
   Si un refus intervient, deux options :
   - publier l'application Flutter native du dossier `App-mobile`
     (`com.sahasantemali.saha_sante`), plus complète ;
   - ajouter de vraies fonctions natives à l'app Capacitor (scan natif,
     notifications, mode hors ligne).
2. **Compte de test** : Play Console demande des identifiants valides pour
   vérifier l'app. Créez un compte patient de démonstration avant de soumettre.
3. **Suppression de compte** : préparer une URL publique de demande de
   suppression si Play Console l'exige.
4. **versionCode** : pour chaque nouvel upload, incrémenter `versionCode`
   (2, 3, …) et `versionName` dans `android/app/build.gradle`.
5. **Clé de signature** : ne jamais perdre `saha-upload.jks` ni son mot de
   passe.
6. **Android 15/16** : tester l'affichage edge-to-edge et les barres système
   sur un appareil réel.
7. **Mise à jour du site** : l'app charge le site en direct. Les changements
   web sont visibles sans nouvel AAB ; un nouvel AAB n'est nécessaire que pour
   un changement natif (icône, permissions, plugins, package, version).

## 7. Rebuild (pour mémoire)

Depuis `prescription-pal-main/android` avec **JDK 21** :

```powershell
$env:JAVA_HOME = "C:\Program Files\Eclipse Adoptium\jdk-21.0.13.9-hotspot"
.\gradlew.bat bundleRelease --no-daemon
```

Le fichier sort dans :

```
android/app/build/outputs/bundle/release/app-release.aab
```

Pour régénérer l'APK de test universel, utiliser `bundletool` :

```powershell
java -jar bundletool-all-1.18.1.jar build-apks `
  --bundle=app-release.aab `
  --output=saha-sante-universal.apks `
  --mode=universal `
  --ks=android/keystore/saha-upload.jks `
  --ks-key-alias=upload `
  --ks-pass=pass:<mot_de_passe> `
  --key-pass=pass:<mot_de_passe>
```

Puis extraire `universal.apk` du fichier `.apks`.
