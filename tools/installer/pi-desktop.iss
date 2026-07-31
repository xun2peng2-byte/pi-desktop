; ============================================================================
; pi-desktop 一键引导安装程序（Inno Setup 6）
;
; 编译：
;   ISCC.exe /DAppVersion=1.5.2 tools/installer/pi-desktop.iss
; 或由 tools/release.js --installer 自动调用。
;
; 输入：release/pi-desktop-win32-x64/  绿色版目录（tools/pack.js 产物）
; 输出：release/installer/pi-desktop-setup-<version>.exe
;
; 向导内容：欢迎 → 选择安装目录 → 附加任务（桌面图标/开机启动）→ 安装 → 完成
; ============================================================================

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

; 待打包的绿色版目录。vendor/pi 下存在超长路径（>240 字符），
; 若编译报“系统找不到指定的路径”，由 release.js 先 robocopy 到短路径暂存目录再编译。
#ifndef SourceDir
  #define SourceDir "..\..\release\pi-desktop-win32-x64"
#endif

#define AppName "pi-desktop"
#define AppDisplayName "pi-desktop 智慧医疗桌面工作站"
#define AppPublisher "永州市中心医院自研专班"
#define AppExeName "pi-desktop.exe"

[Setup]
AppId={{8F4E9A2C-6D3B-4A1E-9C5D-1A2B3C4D5E6F}
AppName={#AppDisplayName}
AppVersion={#AppVersion}
AppPublisher={#AppPublisher}
; 默认安装到用户目录，无需管理员权限
DefaultDirName={autopf}\pi-desktop
DefaultGroupName={#AppDisplayName}
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
; 输出
OutputDir=..\..\release\installer
OutputBaseFilename=pi-desktop-setup-{#AppVersion}
; 图标与外观
SetupIconFile=..\..\assets\icon.ico
WizardStyle=modern
WizardSizePercent=110
; 压缩（lzma2 极限压缩对大体积 Electron 目录最划算，代价是编译稍慢）
Compression=lzma2/ultra64
SolidCompression=yes
; 卸载
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppDisplayName}
; 版本信息
VersionInfoVersion={#AppVersion}.0
VersionInfoCompany={#AppPublisher}
VersionInfoDescription={#AppDisplayName} 安装程序
VersionInfoProductName={#AppDisplayName}
VersionInfoProductVersion={#AppVersion}.0
; 覆盖安装时直接升级（保留用户数据，数据在 userData 目录不在安装目录）
UsePreviousAppDir=yes
DirExistsWarning=no
DisableProgramGroupPage=yes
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
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=这将在你的计算机上安装 [name/ver]。%n%n建议你在继续之前关闭所有其他应用程序。
ClickNext=单击“下一步”继续，或单击“取消”退出安装程序。
SelectDirTitle=选择安装位置
SelectDirDesc=[name] 将安装到哪个文件夹？
SelectDirLabel3=安装程序将把 [name] 安装到以下文件夹。
SelectDirBrowseLabel=单击“下一步”继续。如果你想选择其他文件夹，请单击“浏览”。
DiskSpaceMBLabel=至少需要 [mb] MB 的可用磁盘空间。
SelectTasksTitle=选择附加任务
SelectTasksDesc=要执行哪些附加任务？
SelectTasksLabel2=选择安装 [name] 时要执行的附加任务，然后单击“下一步”。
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
FinishedLabel=已在你的计算机上完成 [name] 的安装。%n%n单击“完成”退出安装程序。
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
; 整个绿色版目录（排除用户数据目录——正常绿色版解压即用不含 userData，防御性排除）
Source: "{#SourceDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs; Excludes: "userData\*"

[Icons]
Name: "{autoprograms}\{#AppDisplayName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\app\assets\icon.ico"
Name: "{autodesktop}\{#AppDisplayName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\resources\app\assets\icon.ico"; Tasks: desktopicon
Name: "{userstartup}\{#AppDisplayName}"; Filename: "{app}\{#AppExeName}"; Tasks: startupicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "立即启动 {#AppDisplayName}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; 卸载前确保进程退出（静默执行，不阻塞卸载）
Filename: "taskkill"; Parameters: "/F /IM {#AppExeName}"; Flags: runhidden; RunOnceId: "killapp"

[Code]
// 安装前关闭正在运行的 pi-desktop，避免文件占用导致安装失败
function InitializeSetup(): Boolean;
var
  ResultCode: Integer;
begin
  Exec('taskkill', '/F /IM {#AppExeName}', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
  Result := True;
end;
