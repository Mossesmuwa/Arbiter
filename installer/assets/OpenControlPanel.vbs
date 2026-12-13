' Arbiter control panel launcher.
' Opens Microsoft Edge in app mode and falls back to the default browser.
Option Explicit

Dim shell, fso, url, edge, candidates, i

url = "http://127.0.0.1:17373/"
Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

candidates = Array( _
  shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\Microsoft\Edge\Application\msedge.exe", _
  shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\Microsoft\Edge\Application\msedge.exe", _
  shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Microsoft\Edge\Application\msedge.exe" _
)

edge = ""
For i = 0 To UBound(candidates)
  If fso.FileExists(candidates(i)) Then
    edge = candidates(i)
    Exit For
  End If
Next

If edge <> "" Then
  shell.Run Chr(34) & edge & Chr(34) & " --app=" & url, 1, False
Else
  shell.Run url, 1, False
End If
