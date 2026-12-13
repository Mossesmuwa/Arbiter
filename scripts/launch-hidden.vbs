' Arbiter hidden launcher.
' Finds node.exe on PATH and starts src\index.js next to this script with no
' console window. install.ps1 also generates ArbiterService.vbs with an
' absolute path to node.exe; this file is the portable fallback.
Option Explicit

Dim fso, shell, base, nodeExe, cmd, portValue, extraArgs

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

base = fso.GetParentFolderName(WScript.ScriptFullName)

' Allow this file to live in scripts\ inside a checkout as well as in the
' installed application root.
If Not fso.FileExists(base & "\src\index.js") Then
  If fso.FileExists(base & "\..\src\index.js") Then
    base = fso.GetParentFolderName(base)
  End If
End If

nodeExe = FindNode()
If nodeExe = "" Then nodeExe = "node.exe"

' ARBITER_PORT in the environment wins when numeric; ARBITER_HOME needs no
' handling here because the child node process inherits this environment
' and the server reads ARBITER_HOME itself. (install.ps1-generated
' ArbiterService.vbs bakes both values in --port/--data-dir explicitly.)
portValue = Trim(shell.ExpandEnvironmentStrings("%ARBITER_PORT%"))
extraArgs = " --background"
If Len(portValue) > 0 And IsNumeric(portValue) Then
  extraArgs = extraArgs & " --port " & CLng(portValue)
End If

cmd = Chr(34) & nodeExe & Chr(34) & " " & Chr(34) & base & "\src\index.js" & Chr(34) & extraArgs
shell.CurrentDirectory = base
shell.Run cmd, 0, False

Function FindNode()
  Dim pathValue, parts, part, candidate
  FindNode = ""
  pathValue = shell.ExpandEnvironmentStrings("%PATH%")
  parts = Split(pathValue, ";")
  For Each part In parts
    If Len(Trim(part)) > 0 Then
      candidate = Trim(part) & "\node.exe"
      If fso.FileExists(candidate) Then
        FindNode = candidate
        Exit Function
      End If
    End If
  Next
End Function
