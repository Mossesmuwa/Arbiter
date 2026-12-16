; Arbiter - Inno Setup 6 script (per-user install, no admin required).
; Build with:
;   ISCC.exe installer\arbiter.iss
; build-installer.ps1 stages installer\payload\ first and passes
; /DMyAppVersion=<version> when needed.

#ifndef MyAppVersion
  #define MyAppVersion "0.2.0"
#endif

#define MyAppName "Arbiter"
#define MyAppPublisher "Arbiter"
#define MyAppTagline "Human-approved execution for AI."
#define MyAppExeName "ArbiterService.vbs"

[Setup]
AppId={{B7E4B0C2-6A4F-4A67-9C1D-3E2F5A8D7C91}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppComments={#MyAppTagline}
DefaultDirName={localappdata}\Programs\Arbiter
DefaultGroupName=Arbiter
DisableProgramGroupPage=yes
DisableDirPage=auto
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=ArbiterSetup-{#MyAppVersion}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
AllowNoIcons=yes
UninstallDisplayName={#MyAppName}
UninstallDisplayIcon={sys}\shell32.dll
VersionInfoVersion=0.2.0.0
VersionInfoCompany={#MyAppPublisher}
VersionInfoDescription={#MyAppName} Setup
VersionInfoProductName={#MyAppName}
VersionInfoProductVersion={#MyAppVersion}
; SetupIconFile=assets\arbiter.ico
SetupLogging=yes
CloseApplications=no

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a &desktop shortcut"; GroupDescription: "Additional shortcuts:"

[Files]
Source: "payload\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Arbiter Control Panel"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\OpenControlPanel.vbs"""; IconFilename: "{sys}\shell32.dll"; IconIndex: 13; Comment: "Open the Arbiter control panel"
Name: "{group}\Arbiter Extension Folder"; Filename: "{app}\extension"; IconFilename: "{sys}\shell32.dll"; IconIndex: 3; Comment: "Open the Firefox extension folder"
Name: "{group}\Uninstall Arbiter"; Filename: "{uninstallexe}"; Comment: "Uninstall Arbiter"
Name: "{userdesktop}\Arbiter Control Panel"; Filename: "{sys}\wscript.exe"; Parameters: """{app}\OpenControlPanel.vbs"""; IconFilename: "{sys}\shell32.dll"; IconIndex: 13; Comment: "Open the Arbiter control panel"; Tasks: desktopicon
Name: "{userdesktop}\Arbiter Extension Folder"; Filename: "{app}\extension"; IconFilename: "{sys}\shell32.dll"; IconIndex: 3; Comment: "Open the Firefox extension folder"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Arbiter"; ValueData: """{sys}\wscript.exe"" ""{app}\ArbiterService.vbs"""; Flags: uninsdeletevalue

[Run]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\scripts\install.ps1"" -InstallDir ""{app}"" -SkipCopy -NoStartup -SkipShortcuts -SkipUninstallEntry"; StatusMsg: "Configuring Arbiter..."; Flags: runhidden waituntilterminated
Filename: "{sys}\wscript.exe"; Parameters: """{app}\OpenControlPanel.vbs"""; Description: "Open the Arbiter control panel"; Flags: postinstall nowait skipifsilent unchecked

[UninstallRun]
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\stop-service.ps1"" -InstallDir ""{app}"""; Flags: runhidden waituntilterminated

[UninstallDelete]
Type: files; Name: "{app}\ArbiterService.vbs"
Type: files; Name: "{app}\OpenControlPanel.vbs"
Type: files; Name: "{app}\package.json"
Type: files; Name: "{app}\stop-service.ps1"
Type: files; Name: "{app}\uninstall.ps1"
Type: files; Name: "{app}\start-background.js"
Type: files; Name: "{app}\launch-hidden.vbs"
Type: filesandordirs; Name: "{app}\dist"
Type: filesandordirs; Name: "{app}\node_modules"
Type: filesandordirs; Name: "{app}\src"
Type: filesandordirs; Name: "{app}\public"
Type: filesandordirs; Name: "{app}\extension"
Type: filesandordirs; Name: "{app}\docs"
Type: filesandordirs; Name: "{app}\scripts"
Type: files; Name: "{app}\arbiter-install.json"

[Code]
// Nothing custom is required. The service is stopped by stop-service.ps1 in
// [UninstallRun], and the HKCU Run value is removed by the uninsdeletevalue flag.
