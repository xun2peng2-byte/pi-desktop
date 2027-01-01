; ============================================================================
; pi-desktop 一键引导安装程序（Inno Setup 6）
;
; 编译：
;   ISCC.exe /DAppVersion=1.5.4 tools/installer/pi-desktop.iss
; 或由 tools/release.js --installer 自动调用。
;
; 输入：release/pi-desktop-win32-x64/  绿色版目录（tools/pack.js 产物）
; 输出：release/installer/pi-desktop-setup-<version>.exe
;
; 首屏可直接安装，按需更改目录或自定义快捷方式和开机启动。
; ============================================================================

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

; 待打包的绿色版目录。vendor/pi 下存在超长路径（>240 字符），
; 若编译报“系统找不到指定的路径”，由 release.js 先 robocopy 到短路径暂存目录再编译。
#ifndef SourceDir
  #define SourceDir "..\..\release\pi-desktop-win32-x64"
#endif

#define AppName "PI Desktop"
#define AppDisplayName "PI Desktop"
#define AppPublisher "PI Desktop"
#define AppExeName "pi-desktop.exe"

[Setup]
AppId={{8F4E9A2C-6D3B-4A1E-9C5D-1A2B3C4D5E6F}
AppName={#AppDisplayName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
ArchitecturesAllowed=x64compatible
; 默认安装到用户目录，无需管理员权限
DefaultDirName={autopf}\PI Desktop
DefaultGroupName={#AppDisplayName}
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=commandline
; 输出
OutputDir=..\..\release\installer
OutputBaseFilename=pi-desktop-setup-{#AppVersion}
; 图标与外观
SetupIconFile=..\..\assets\icon.ico
WizardStyle=modern
WizardSizePercent=110
; 压缩：fast 4 线程非固实压缩，安装包编译耗时降低 3x-5x（已压缩的运行时归档单独 nocompression）
Compression=lzma2/fast
LZMANumBlockThreads=4
LZMAUseSeparateProcess=yes
SolidCompression=no
; 卸载
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppDisplayName}
; 版本信息
VersionInfoVersion={#AppVersion}.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription=PI Desktop Installer
VersionInfoProductName={#AppDisplayName}
VersionInfoProductVersion={#AppVersion}.0
; 覆盖安装时直接升级（保留用户数据，数据在 userData 目录不在安装目录）
UsePreviousAppDir=yes
; 仅在确认安装后检测目标目录中被占用的文件，保留其他目录正在运行的实例。
CloseApplications=yes
RestartApplications=no
DirExistsWarning=no
DisableWelcomePage=yes
DisableDirPage=no
DisableProgramGroupPage=yes
DisableReadyPage=yes
AllowNoIcons=yes
; 中文界面
ShowLanguageDialog=no

[Languages]
Name: "default"; MessagesFile: "compiler:Default.isl"

[LangOptions]
LanguageName=简体中文
LanguageID=$0804

; 中文界面文案（基于 Default.isl 覆盖主要向导文案，未覆盖的罕见提示保持英文）
[Messages]
SetupWindowTitle=安装 - %1
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonCancel=取消
ButtonInstall=安装(&I)
ButtonFinish=完成(&F)
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonOK=确定
ButtonBrowse=浏览(&B)...
ButtonWizardBrowse=浏览(&B)...
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=这将在你的计算机上安装 [name/ver]。%n%n建议你在继续之前关闭所有其他应用程序。
ClickNext=单击“下一步”继续，或单击“取消”退出安装程序。
WizardSelectDir=安装 [name]
SelectDirDesc=选择安装位置
SelectDirLabel3=已包含运行环境，无需另装 Node.js 或 Git。安装后登录模型账号或填写 API Key 即可聊天。
SelectDirBrowseLabel=建议保留默认位置，单击“安装”即可。
DiskSpaceMBLabel=至少需要 [mb] MB 的可用磁盘空间。
WizardSelectTasks=自定义安装
SelectTasksDesc=快捷方式和开机启动
SelectTasksLabel2=选择需要的选项，然后单击“安装”。
ReadyLabel1=安装程序已准备好在你的计算机上安装 [name]。
ReadyLabel2a=单击“安装”继续安装，单击“上一步”查看或更改设置。
ReadyLabel2b=单击“安装”继续安装。
ReadyMemoDir=目标位置：
ReadyMemoTasks=附加任务：
InstallingLabel=正在将 [name] 安装到你的计算机，请稍候。
StatusExtractFiles=正在释放文件...
StatusCreateIcons=正在创建快捷方式...
StatusRunProgram=正在启动...
FinishedHeadingLabel=[name] 安装向导完成
FinishedLabel=已安装 [name]。%n%n打开后可以登录订阅账号，或使用模型服务商提供的 API Key。不需要先添加项目。
ExitSetupTitle=退出安装程序
ExitSetupMessage=安装尚未完成。如果你现在退出，程序将不会安装。%n%n你可以稍后再次运行安装程序完成安装。%n%n是否退出安装程序？
ErrorCreatingDir=无法创建目录“%1”
SetupFileCorrupt=安装文件已损坏。请重新下载安装程序。
SetupFileCorruptOrWrongVer=安装文件已损坏，或与本安装程序版本不兼容。请重新下载。
ErrorFunctionFailed=%1 失败；代码 %2。%3
ErrorFunctionFailedWithMessage=%1 失败；代码 %2。%3%4%5%6
WinVersionTooLowError=[name] 需要更新版本的 Windows。
OnlyOnTheseArchitectures=[name] 只能安装在为以下处理器架构设计的 Windows 上：%n%n%1


[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: checkedonce
Name: "startupicon"; Description: "开机自动启动"; GroupDescription: "附加任务："; Flags: unchecked

[Files]
; 整个绿色版目录（排除用户数据目录；已压缩归档以 nocompression 单独打包避免二次压缩）
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "userData\*,resources\app\runtime\git-bash.tar.zst,resources\app\runtime\vendor-supplement.tar.gz"
Source: "{#SourceDir}\resources\app\runtime\git-bash.tar.zst"; DestDir: "{app}\resources\app\runtime"; Flags: ignoreversion nocompression skipifsourcedoesntexist
Source: "{#SourceDir}\resources\app\runtime\vendor-supplement.tar.gz"; DestDir: "{app}\resources\app\runtime"; Flags: ignoreversion nocompression skipifsourcedoesntexist

[Icons]
Name: "{autoprograms}\{#AppDisplayName}"; Check: not WizardNoIcons; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\app\assets\icon.ico"
Name: "{autodesktop}\{#AppDisplayName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\app\assets\icon.ico"; Tasks: desktopicon; Check: not WizardNoIcons
Name: "{userstartup}\{#AppDisplayName}"; Filename: "{app}\{#AppExeName}"; Tasks: startupicon; Check: not WizardNoIcons

[Run]
Filename: "{app}\{#AppExeName}"; Description: "立即启动 {#AppDisplayName}"; Flags: nowait postinstall skipifsilent

[Code]
var
  CustomizeTasks: TNewCheckBox;

procedure UpdateInstallButton(Sender: TObject);
begin
  if CustomizeTasks.Checked then
    WizardForm.NextButton.Caption := SetupMessage(msgButtonNext)
  else
    WizardForm.NextButton.Caption := SetupMessage(msgButtonInstall);
end;

procedure InitializeWizard;
begin
  CustomizeTasks := TNewCheckBox.Create(WizardForm);
  CustomizeTasks.Parent := WizardForm.SelectDirPage;
  CustomizeTasks.Left := WizardForm.DirEdit.Left;
  CustomizeTasks.Top := WizardForm.DirEdit.Top + WizardForm.DirEdit.Height + ScaleY(16);
  CustomizeTasks.Width := WizardForm.DirEdit.Width;
  CustomizeTasks.Caption := '自定义桌面快捷方式和开机启动';
  CustomizeTasks.OnClick := @UpdateInstallButton;
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := (PageID = wpSelectTasks) and not CustomizeTasks.Checked;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  case CurPageID of
    wpSelectDir: UpdateInstallButton(nil);
    wpSelectTasks: WizardForm.NextButton.Caption := SetupMessage(msgButtonInstall);
    wpFinished: WizardForm.NextButton.Caption := SetupMessage(msgButtonFinish);
  end;
end;
