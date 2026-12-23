; Build with build.cjs --compile <payload>; no global Node/PostgreSQL installation.
#ifndef PayloadDir
  #error PayloadDir must name a complete verified production payload
#endif
#ifndef ProgramBytes
  #error ProgramBytes must include actual payload and staging requirements
#endif
#ifndef VCRedistFile
  #error VCRedistFile must name the verified Microsoft VC++ x64 Redistributable
#endif
[Setup]
AppId=AccountExpress.SinglePC
AppName=AccountExpress
AppVersion=0.2.0
DefaultDirName={localappdata}\Programs\AccountExpress
DefaultGroupName=AccountExpress
DisableProgramGroupPage=yes
DisableDirPage=no
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=.checks\output
OutputBaseFilename=AccountExpress-Setup
Compression=lzma2/fast
SolidCompression=yes
WizardStyle=modern
CreateUninstallRegKey=yes
Uninstallable=yes
AllowNoIcons=yes
CloseApplications=no
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "es"; MessagesFile: "compiler:Languages\Spanish.isl"
Name: "en"; MessagesFile: "compiler:Default.isl"

[CustomMessages]
es.DataTitle=Carpeta de datos
es.DataDescription=Elegí dónde guardar tus datos contables.
es.DataPrompt=Los datos se conservan al desinstalar y deben estar fuera de la carpeta del programa.
es.InvalidDestination=No se puede instalar en esas carpetas. Revisá que estén vacías, separadas, sean locales y tengan espacio y permisos de escritura.
es.ConfigureFailed=No se pudo configurar la instalación. Los datos existentes no se sobrescribieron.
es.VCRuntimeNeeded=Falta Microsoft Visual C++ Runtime x64. Se abrirá el instalador oficial de Microsoft; completalo para continuar.
es.VCRuntimeFailed=No se pudo instalar o verificar Microsoft Visual C++ Runtime x64. No se instalaron los archivos de AccountExpress.
es.VCRuntimeRestart=Microsoft Visual C++ requiere reiniciar Windows. Reiniciá y volvé a ejecutar AccountExpress Setup.
en.VCRuntimeNeeded=Microsoft Visual C++ Runtime x64 is required. Its official installer will open; complete it to continue.
en.VCRuntimeFailed=Microsoft Visual C++ Runtime x64 could not be installed or verified. AccountExpress program files were not installed.
en.VCRuntimeRestart=Microsoft Visual C++ requires a Windows restart. Restart Windows and run AccountExpress Setup again.
es.StartApp=Iniciar AccountExpress
es.StopFirst=Cerrá AccountExpress antes de desinstalar. No se pudo detener la instancia propia de forma segura.
en.DataTitle=Data directory
en.DataDescription=Choose where to store your accounting data.
en.DataPrompt=Data is retained on uninstall and must be separate from the program directory.
en.InvalidDestination=Cannot install in these directories. They must be empty, separate, local, writable and have sufficient free space.
en.ConfigureFailed=Installation configuration failed. Existing data was not overwritten.
en.StartApp=Start AccountExpress
en.StopFirst=Close AccountExpress before uninstalling. The owned runtime could not be stopped safely.

es.MailTitle=Autorizacion de correo
es.MailDescription=Ingresa el codigo individual recibido de AccountExpress.
es.MailPrompt=Codigo de autorizacion:
es.MailInvalid=El codigo de autorizacion es incorrecto o vencido.
en.MailTitle=Mail authorization
en.MailDescription=Enter the individual authorization code you received from AccountExpress.
en.MailPrompt=Authorization code:
en.MailInvalid=The authorization code is invalid or expired.

[Files]
Source: "{#VCRedistFile}"; DestName: "vc_redist.x64.exe"; Flags: dontcopy
Source: "{#PayloadDir}\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion
Source: "{#PayloadDir}\relay-code.cjs"; Flags: dontcopy
Source: "{#PayloadDir}\runtime\node\node.exe"; Flags: dontcopy
Source: "{#PayloadDir}\preflight.cjs"; Flags: dontcopy

[Icons]
Name: "{group}\AccountExpress"; Filename: "{app}\start.cmd"; WorkingDir: "{app}"
Name: "{group}\Detener AccountExpress"; Filename: "{app}\stop.cmd"; WorkingDir: "{app}"
Name: "{group}\Desinstalar AccountExpress"; Filename: "{uninstallexe}"

[Run]
Filename: "{app}\start.cmd"; Description: "{cm:StartApp}"; Flags: postinstall shellexec nowait skipifsilent

[UninstallDelete]
; Only the installation pointer is generated in app; never recursively remove {app} or data.
Type: files; Name: "{app}\.accountexpress-install.json"

[Code]
var
  DataPage: TInputDirWizardPage;
  MailPage: TInputQueryWizardPage;
  RelayTemp: String;
  PreflightExtracted: Boolean;

procedure InitializeWizard();
begin
  DataPage := CreateInputDirPage(wpSelectDir, CustomMessage('DataTitle'), CustomMessage('DataDescription'), CustomMessage('DataPrompt'), False, '');
  DataPage.Add('');
  DataPage.Values[0] := ExpandConstant('{param:DATADIR|{localappdata}\AccountExpress-data}');
  MailPage := CreateInputQueryPage(DataPage.ID, CustomMessage('MailTitle'), CustomMessage('MailDescription'), '');
  MailPage.Add(CustomMessage('MailPrompt'), True);
  RelayTemp := ExpandConstant('{tmp}\mail-authorization.txt');
end;

function ValidateDestinations(): Boolean;
var
  ExitCode: Integer;
  Args: String;
begin
  if not PreflightExtracted then begin
    ExtractTemporaryFile('node.exe');
    ExtractTemporaryFile('preflight.cjs');
    ExtractTemporaryFile('relay-code.cjs');
    PreflightExtracted := True;
  end;
  Args := '"' + ExpandConstant('{tmp}\preflight.cjs') + '" --program-dir "' + WizardDirValue() + '" --data-dir "' + DataPage.Values[0] + '" --program-bytes {#ProgramBytes} --data-bytes 536870912';
  Result := Exec(ExpandConstant('{tmp}\node.exe'), Args, ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ExitCode);
  Result := Result and (ExitCode = 0);
end;

function ValidateMail(): Boolean;
var
  ExitCode: Integer;
begin
  Result := False;
  if Length(MailPage.Values[0]) > 5500 then Exit;
  if not SaveStringToFile(RelayTemp, MailPage.Values[0], False) then Exit;
  Result := Exec(ExpandConstant('{tmp}\node.exe'), '"' + ExpandConstant('{tmp}\relay-code.cjs') + '" "' + RelayTemp + '"', ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, ExitCode);
  Result := Result and (ExitCode = 0);
  DeleteFile(RelayTemp);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
begin
  Result := True;
  if CurPageID = DataPage.ID then begin
    Result := ValidateDestinations();
    if not Result then MsgBox(CustomMessage('InvalidDestination'), mbError, MB_OK);
  end;
  if CurPageID = MailPage.ID then begin
    Result := ValidateMail();
    if not Result then MsgBox(CustomMessage('MailInvalid'), mbError, MB_OK);
  end;
end;

function VCRuntimePresent(): Boolean;
var
  Runtime, CppRuntime: Int64;
  Required: Int64;
begin
  Required := PackVersionComponents(14, 52, 37025, 0);
  Result := GetPackedVersion(ExpandConstant('{sys}\vcruntime140.dll'), Runtime) and
            GetPackedVersion(ExpandConstant('{sys}\msvcp140.dll'), CppRuntime);
  if Result then
    Result := (ComparePackedVersion(Runtime, Required) >= 0) and
              (ComparePackedVersion(CppRuntime, Required) >= 0);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  ExitCode: Integer;
begin
  Result := '';
  if not ValidateDestinations() then begin
    Result := CustomMessage('InvalidDestination');
    Exit;
  end;
  if not ValidateMail() then begin
    Result := CustomMessage('MailInvalid');
    Exit;
  end;
  if VCRuntimePresent() then Exit;
  Result := CustomMessage('VCRuntimeFailed');
  if WizardSilent() then Exit;
  if MsgBox(CustomMessage('VCRuntimeNeeded'), mbInformation, MB_OKCANCEL) <> IDOK then Exit;
  ExtractTemporaryFile('vc_redist.x64.exe');
  if not ShellExec('runas', ExpandConstant('{tmp}\vc_redist.x64.exe'), '/install /norestart',
                   ExpandConstant('{tmp}'), SW_SHOW, ewWaitUntilTerminated, ExitCode) then Exit;
  Log('Microsoft VC++ Redistributable exit code: ' + IntToStr(ExitCode));
  if (ExitCode = 3010) or (ExitCode = 1641) then begin
    NeedsRestart := True;
    Result := CustomMessage('VCRuntimeRestart');
    Exit;
  end;
  if (ExitCode = 0) and VCRuntimePresent() then Result := '';
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  ExitCode: Integer;
begin
  if CurStep = ssPostInstall then begin
    if not SaveStringToFile(RelayTemp, MailPage.Values[0], False) then RaiseException(CustomMessage('ConfigureFailed'));
    try
      if not Exec(ExpandConstant('{app}\runtime\node\node.exe'), '"' + ExpandConstant('{app}\launcher.cjs') + '" --configure --data-dir "' + DataPage.Values[0] + '" --relay-code-file "' + RelayTemp + '"', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ExitCode) then
        RaiseException(CustomMessage('ConfigureFailed'));
      if ExitCode <> 0 then RaiseException(CustomMessage('ConfigureFailed'));
    finally
      DeleteFile(RelayTemp);
      MailPage.Values[0] := '';
    end;
  end;
end;

procedure DeinitializeSetup();
begin
  if RelayTemp <> '' then DeleteFile(RelayTemp);
end;

function InitializeUninstall(): Boolean;
var
  ExitCode: Integer;
begin
  Result := Exec(ExpandConstant('{app}\runtime\node\node.exe'), '"' + ExpandConstant('{app}\launcher.cjs') + '" --stop', ExpandConstant('{app}'), SW_HIDE, ewWaitUntilTerminated, ExitCode);
  Result := Result and (ExitCode = 0);
  if not Result then MsgBox(CustomMessage('StopFirst'), mbError, MB_OK);
end;

{ Only remove empty directories from the known application-owned cache.
  Never follow reparse points, delete cache files or recurse into data. }
function PlainDirectory(const Dir: String): Boolean;
var
  Info: TFindRec;
begin
  Result := False;
  if FindFirst(Dir, Info) then begin
    Result := (Info.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0) and
              (Info.Attributes and $400 = 0);
    FindClose(Info);
  end;
end;

procedure RemoveEmptyCacheDirectories(const Dir: String);
var
  Info: TFindRec;
begin
  if not PlainDirectory(Dir) then Exit;
  if FindFirst(Dir + '\*', Info) then begin
    repeat
      if (Info.Name <> '.') and (Info.Name <> '..') and
         (Info.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0) and
         (Info.Attributes and $400 = 0) then
        RemoveEmptyCacheDirectories(Dir + '\' + Info.Name);
    until not FindNext(Info);
    FindClose(Info);
  end;
  RemoveDir(Dir);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  AppDir, ModulesDir: String;
begin
  if CurUninstallStep <> usPostUninstall then Exit;
  AppDir := ExpandConstant('{app}');
  ModulesDir := AppDir + '\node_modules';
  if PlainDirectory(AppDir) and PlainDirectory(ModulesDir) then begin
    RemoveEmptyCacheDirectories(ModulesDir + '\.cache');
    RemoveDir(ModulesDir);
  end;
  if PlainDirectory(AppDir) then RemoveDir(AppDir);
end;