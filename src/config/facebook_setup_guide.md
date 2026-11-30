# Facebook Developer App & Android Key Hash Setup Guide

Ye file Facebook Developer Console, Android Key Hash commands aur Admin Panel configuration ke liye permanent reference guide hai.

---

## 1. Android Key Hash Commands

Meta (Facebook) ko Android app verify karne ke liye **Base64 Key Hash** chahiye hota hai.

### A. Debug Key Hash (Testing / Development ke liye)
Windows PowerShell me bina kisi OpenSSL install kiye seedha ye command run kar sakte hain:

```powershell
keytool -exportcert -alias androiddebugkey -keystore "$env:USERPROFILE\.android\debug.keystore" -storepass android | powershell -command "$b = [System.IO.BinaryReader]::new([System.Console]::OpenStandardInput()).ReadBytes(10000); $sha = [System.Security.Cryptography.SHA1]::Create(); [Convert]::ToBase64String($sha.ComputeHash($b))"
```

*Ya fir standard OpenSSL ke sath:*
```bash
keytool -exportcert -alias androiddebugkey -keystore "%USERPROFILE%\.android\debug.keystore" -storepass android | openssl sha1 -binary | openssl base64
```
*(Debug password poochhe to enter karein: `android`)*

---

### B. Release Key Hash (Production Signed APK / AAB ke liye)
Agar aapke paas apni release `.jks` ya `.keystore` file hai:

```powershell
keytool -exportcert -alias YOUR_RELEASE_KEY_ALIAS -keystore "PATH_TO_YOUR_KEYSTORE.jks" | powershell -command "$b = [System.IO.BinaryReader]::new([System.Console]::OpenStandardInput()).ReadBytes(10000); $sha = [System.Security.Cryptography.SHA1]::Create(); [Convert]::ToBase64String($sha.ComputeHash($b))"
```

*Ya fir OpenSSL ke sath:*
```bash
keytool -exportcert -alias YOUR_RELEASE_KEY_ALIAS -keystore YOUR_RELEASE_KEY_PATH | openssl sha1 -binary | openssl base64
```

---

### C. Google Play Console Key Hash (Sabse Important for Play Store Live App)
Jab app Google Play Console par upload hoti hai, to Google use apni key se sign karta hai.
1. **Google Play Console** open karein -> Apna app select karein.
2. Left menu me: **Release** -> **Setup** -> **App Integrity**.
3. **App signing key certificate** ke andar **SHA-1 certificate fingerprint** copy karein (Example: `3B:DA:A0:5F:...`).
4. Is SHA-1 Hex ko Base64 me convert karne ke liye PowerShell me ye chalayein:
```powershell
$sha1 = "YOUR:SHA1:FINGERPRINT:HERE".Replace(":", "")
[Convert]::ToBase64String([byte[]]($sha1 -split '(..)' | ? { $_ } | % { [Convert]::ToByte($_, 16) }))
```
Jo output aayega (ending with `=`), wahi aapka **Release Key Hash** hai!

---

## 2. Facebook Developer Console me kya Set karna hai?

URL: [https://developers.facebook.com/apps](https://developers.facebook.com/apps)

1. **App Details & Platform**:
   - Left menu: **App settings** -> **Basic**
   - Niche scroll karke click karein: **+ Add Platform** -> select **Android**.
   - **Google Play Package Name**: `com.app.filive`
   - **Class Name**: `com.app.filive.MainActivity`
   - **Key Hashes**: Yaha upar generate kiya hua **Debug Key Hash** aur **Release Key Hash** dono daalein.
   - Click **Save Changes**.

2. **Facebook Login Settings**:
   - Left menu: **Use cases** ya **Facebook Login** -> **Settings**.
   - **Client OAuth Login**: ON / Yes.
   - **Web OAuth Login**: ON / Yes.
   - **Enforce HTTPS**: Yes.

3. **App ko LIVE karna**:
   - Top bar me App status **Development** hoga, use switch karke **Live** karein.
   - Live karne ke liye Meta aapse **Privacy Policy URL** poochhega (e.g., `https://filive.app/privacy-policy`).
   - App Category select karein (e.g., Entertainment / Social).

4. **Keys Copy karein**:
   - **App ID**: Top bar ya Basic settings me dikhega.
   - **App Secret**: Basic settings me "App secret" ke aage `Show` button par click karke copy karein.
   - **Client Token**: Left menu **App settings** -> **Advanced** -> Niche scroll karein -> **Client token** copy karein.

---

## 3. Admin Panel me kya Set karna hai?

1. **Filive Admin Panel** open karein.
2. Left Menu se **App Settings** me jaayein.
3. **Social & Auth** tab par click karein.
4. Niche diye 4 fields fill karein:
   - **Facebook Login Enabled**: `ON` (Toggle switch on karein)
   - **Facebook App ID**: Meta se copy kiya hua `App ID`
   - **Facebook App Secret**: Meta se copy kiya hua `App Secret`
   - **Facebook Client Token**: Meta se copy kiya hua `Client Token`
5. **Save Changes** par click karein.

---

## 4. Mobile App (Flutter) me update

Jab aapke paas final App ID aur Client Token aa jaye:
File: `filive-app/android/app/src/main/res/values/strings.xml`
```xml
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <string name="app_name">Filive</string>
    <string name="facebook_app_id">YOUR_APP_ID</string>
    <string name="fb_login_protocol_scheme">fbYOUR_APP_ID</string>
    <string name="facebook_client_token">YOUR_CLIENT_TOKEN</string>
</resources>
```
*Note: `fb_login_protocol_scheme` me `fb` ke turant baad App ID aati hai bina kisi space ke (e.g., `fb1498340645678792`).*
