!include "x64.nsh"

!macro customInit
  InitPluginsDir
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
  ${EndIf}
  ${If} ${FileExists} "$SYSDIR\shixu-todo-cli.exe"
    ReadRegStr $R8 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${If} $R8 == ""
      ReadRegStr $R8 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
    ${EndIf}
    StrCpy $R9 1
    ${If} ${FileExists} "$R8\resources\cli\shixu-todo-cli.exe"
      ClearErrors
      ExecWait '"$R8\resources\cli\shixu-todo-cli.exe" --installer-compare "$SYSDIR\shixu-todo-cli.exe"' $R9
      ${If} ${Errors}
        StrCpy $R9 1
      ${EndIf}
    ${EndIf}
    ${If} $R9 != 0
      SetErrorLevel 1
      Abort "System32 中已存在不属于本安装的 shixu-todo-cli.exe，安装器不会覆盖它。"
    ${EndIf}
    ClearErrors
    CopyFiles /SILENT "$R8\resources\cli\shixu-todo-cli.exe" "$PLUGINSDIR\old-shixu-todo-cli.exe"
    ${If} ${Errors}
      SetErrorLevel 1
      Abort "无法验证已安装的 shixu-todo-cli。"
    ${EndIf}
  ${EndIf}
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
!macroend

!macro customInstall
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
  ${EndIf}
  ${If} ${FileExists} "$SYSDIR\shixu-todo-cli.exe"
    StrCpy $R9 1
    ${If} ${FileExists} "$PLUGINSDIR\old-shixu-todo-cli.exe"
      ClearErrors
      ExecWait '"$PLUGINSDIR\old-shixu-todo-cli.exe" --installer-compare "$SYSDIR\shixu-todo-cli.exe"' $R9
      ${If} ${Errors}
        StrCpy $R9 1
      ${EndIf}
    ${EndIf}
    ${If} $R9 != 0
      SetErrorLevel 1
      Abort "System32 中的 shixu-todo-cli.exe 已更改，安装器不会覆盖它。"
    ${EndIf}
    ClearErrors
    Delete "$SYSDIR\shixu-todo-cli.exe"
    ${If} ${Errors}
      SetErrorLevel 1
      Abort "无法更新 System32 中的 shixu-todo-cli.exe。"
    ${EndIf}
  ${EndIf}
  ClearErrors
  CopyFiles /SILENT "$INSTDIR\resources\cli\shixu-todo-cli.exe" "$SYSDIR\shixu-todo-cli.exe"
  ${If} ${Errors}
    SetErrorLevel 1
    Abort "无法安装 shixu-todo-cli 到 System32。"
  ${EndIf}
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
!macroend

!macro customUnInstall
  ${IfNot} ${isUpdated}
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
  ${EndIf}
  ${If} ${FileExists} "$SYSDIR\shixu-todo-cli.exe"
    StrCpy $0 -1
    ClearErrors
    ExecWait '"$INSTDIR\resources\cli\shixu-todo-cli.exe" --installer-compare "$SYSDIR\shixu-todo-cli.exe"' $0
    ${IfNot} ${Errors}
    ${AndIf} $0 == 0
      ClearErrors
      Delete "$SYSDIR\shixu-todo-cli.exe"
      ${If} ${Errors}
        SetErrorLevel 1
        Abort "无法移除 System32 中的 shixu-todo-cli.exe。"
      ${EndIf}
    ${Else}
      DetailPrint "System32 中的 shixu-todo-cli.exe 已被更改，保留该文件。"
    ${EndIf}
  ${EndIf}
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
  ${EndIf}
!macroend
