Option Explicit

Dim fso, shell, baseDir, baseUrl, i, ready

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
baseDir = fso.GetParentFolderName(WScript.ScriptFullName)
baseUrl = "http://127.0.0.1:3460"

If IsHealthy(baseUrl) Then
  OpenBrowser baseUrl
  WScript.Quit 0
End If

On Error Resume Next
shell.CurrentDirectory = baseDir
If Err.Number <> 0 Then
  MsgBox "Cannot set working directory: " & baseDir & vbCrLf & Err.Description, 16, "local-bili-dl"
  WScript.Quit 1
End If
Err.Clear
shell.Environment("PROCESS").Remove "BILI_STDIO_LOG"
Err.Clear
shell.Run "node server.js", 0, False
If Err.Number <> 0 Then
  MsgBox "Failed to launch node server.js. Make sure Node.js is in PATH." & vbCrLf & Err.Description, 16, "local-bili-dl"
  WScript.Quit 1
End If
On Error GoTo 0

ready = False
For i = 1 To 60
  WScript.Sleep 500
  If IsHealthy(baseUrl) Then
    ready = True
    Exit For
  End If
Next

If ready Then
  OpenBrowser baseUrl
  WScript.Quit 0
Else
  MsgBox "Server did not become ready at " & baseUrl & "." & vbCrLf & "Run start.bat to see the last lines of logs\server.log.", 48, "local-bili-dl"
  WScript.Quit 1
End If

Sub OpenBrowser(url)
  If shell.ExpandEnvironmentStrings("%BILI_NO_BROWSER%") = "%BILI_NO_BROWSER%" Then
    shell.Run """" & url & "/""", 1, False
  End If
End Sub

Function IsHealthy(url)
  Dim http, body
  IsHealthy = False
  On Error Resume Next
  Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
  If Err.Number <> 0 Then
    Err.Clear
    Exit Function
  End If
  http.setTimeouts 500, 500, 1000, 1500
  http.open "GET", url & "/api/health", False
  http.send
  If Err.Number = 0 Then
    If http.status = 200 Then
      body = http.responseText
      If InStr(body, "local-bili-dl") > 0 Then IsHealthy = True
    End If
  End If
  Err.Clear
  On Error GoTo 0
End Function
