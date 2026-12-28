Unicode true
RequestExecutionLevel user
Name "VoiceRoom ${RELEASE_VERSION}"
OutFile "${RELEASE_WRAPPER}"
SetCompress off
ShowInstDetails nevershow

!include "FileFunc.nsh"
!include "LogicLib.nsh"
!include "MUI2.nsh"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Russian"

Section
  SetOutPath "$LOCALAPPDATA\VoiceRoom\release-cache\${RELEASE_VERSION}"
  File "/oname=VoiceRoom-${RELEASE_VERSION}-Setup.exe" "${RELEASE_INSTALLER}"
  File "/oname=VoiceRoom-${RELEASE_VERSION}-Setup.update.json" "${RELEASE_MANIFEST}"

  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "--cache-only" $R1
  ${IfNot} ${Errors}
    SetErrorLevel 0
    Return
  ${EndIf}

  ClearErrors
  ${If} ${Silent}
    ExecWait '"$OUTDIR\VoiceRoom-${RELEASE_VERSION}-Setup.exe" /S --updated --force-run' $0
  ${Else}
    ExecWait '"$OUTDIR\VoiceRoom-${RELEASE_VERSION}-Setup.exe"' $0
  ${EndIf}
  ${If} ${Errors}
    SetErrorLevel 1
  ${Else}
    SetErrorLevel $0
  ${EndIf}
SectionEnd
