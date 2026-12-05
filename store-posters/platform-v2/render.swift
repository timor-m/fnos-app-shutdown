import AppKit
import Foundation

// Explicit AppKit text and image layout; no AI repainting of brand or app UI.
struct Page { let id:String; let slug:String; let label:String; let lines:[String]; let support:String }
let pages=[
 Page(id:"01",slug:"status",label:"运行状态",lines:["设备作息","心中有数"],support:"开关、工作时段与近期动作，集中查看"),
 Page(id:"02",slug:"settings",label:"关机策略",lines:["关机时机","由你设定"],support:"工作时段与空闲阈值，按需配置"),
 Page(id:"03",slug:"wake",label:"开机计划",lines:["按时开机","有序安排"],support:"工作日与周末，分别安排唤醒计划"),
 Page(id:"04",slug:"logs",label:"运行日志",lines:["每次运行","有迹可查"],support:"按日期与结果筛选，回看检测过程"),
 Page(id:"05",slug:"checks",label:"逐项检测",lines:["空闲条件","逐项核对"],support:"CPU、网络与会话状态，逐项查看")]


let output=URL(fileURLWithPath:#filePath).deletingLastPathComponent()
let repo=output.deletingLastPathComponent().deletingLastPathComponent()
let logo=NSImage(contentsOf:repo.appendingPathComponent("packages/ui/src/assets/app-icon.png"))!
func color(_ r:CGFloat,_ g:CGFloat,_ b:CGFloat,_ a:CGFloat=1)->NSColor {NSColor(srgbRed:r,green:g,blue:b,alpha:a)}
let ink=color(0.055,0.12,0.34),muted=color(0.34,0.37,0.43)
let brandName="STSongti-SC-Bold",bodyName="PingFangSC-Regular",headlineName="STSongti-SC-Bold"
guard NSFont(name:brandName,size:40) != nil,NSFont(name:bodyName,size:22) != nil,NSFont(name:headlineName,size:80) != nil else {fatalError("Required CJK fonts unavailable")}
print("Brand font:",NSFont(name:brandName,size:40)!.fontName)
for format in ["pc","mobile","tablet"] {
 let mobile=format=="mobile",tablet=format=="tablet"
 let w:CGFloat=mobile ? 750 : tablet ? 1600 : 1920
 let h:CGFloat=mobile ? 1624 : tablet ? 1200 : 1080
 for page in pages {
  let rep=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:Int(w),pixelsHigh:Int(h),bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
  let context=NSGraphicsContext(bitmapImageRep:rep)!
  NSGraphicsContext.saveGraphicsState();NSGraphicsContext.current=context
  let cg=context.cgContext
  func rect(_ x:CGFloat,_ y:CGFloat,_ width:CGFloat,_ height:CGFloat)->NSRect {NSRect(x:x,y:h-y-height,width:width,height:height)}
  func text(_ s:String,_ x:CGFloat,_ y:CGFloat,_ width:CGFloat,_ height:CGFloat,_ font:String,_ size:CGFloat,_ c:NSColor=ink,_ align:NSTextAlignment = .left) {
   let style=NSMutableParagraphStyle();style.alignment=align;style.lineBreakMode = .byWordWrapping;style.lineSpacing=mobile ? 5 : 9
   let string=NSAttributedString(string:s,attributes:[.font:NSFont(name:font,size:size)!, .foregroundColor:c,.paragraphStyle:style])
   string.draw(in:rect(x,y,width,height))
  }
  color(0.985,0.980,0.973).setFill();NSRect(x:0,y:0,width:w,height:h).fill()
  let gradient=CGGradient(colorsSpace:CGColorSpaceCreateDeviceRGB(),colors:[color(0.77,0.79,1,0.46).cgColor,color(0.985,0.980,0.973,0).cgColor] as CFArray,locations:[0,1])!
  cg.drawRadialGradient(gradient,startCenter:CGPoint(x:w,y:h),startRadius:0,endCenter:CGPoint(x:w,y:h),endRadius:w*0.74,options:[])
  let arc=NSBezierPath(ovalIn:rect(-w*0.26,h*0.78,w*0.62,w*0.62));color(0.30,0.34,0.96,0.18).setStroke();arc.lineWidth=1.3;arc.stroke()
  let pad:CGFloat=mobile ? 44 : tablet ? 60 : 64
  let logoSize:CGFloat=mobile ? 48 : tablet ? 68 : 74
  let headerY:CGFloat=mobile ? 40 : 60
  logo.draw(in:rect(pad,headerY,logoSize,logoSize),from:.zero,operation:.sourceOver,fraction:1)
  text("智能关机",pad+logoSize+(mobile ? 16 : 22),headerY+(mobile ? 2 : 5),mobile ? 300 : 340,logoSize,brandName,mobile ? 30 : tablet ? 40 : 42)
  let titleSize:CGFloat=mobile ? 64 : tablet ? 76 : 92
  let titleY:CGFloat=mobile ? 128 : tablet ? 390 : 310
  let lineStep:CGFloat=mobile ? 82 : tablet ? 110 : 130
  let copyW:CGFloat=mobile ? 662 : tablet ? 342 : 420
  text(page.lines[0],pad,titleY,copyW,titleSize*1.5,headlineName,titleSize)
  text(page.lines[1],pad,titleY+lineStep,copyW,titleSize*1.5,headlineName,titleSize)
  let supportY=mobile ? 314.0 : tablet ? 638.0 : 616.0
  let supportCopy=mobile ? page.support : page.support.replacingOccurrences(of:"，",with:"\n")
  text(supportCopy,pad,supportY,copyW,mobile ? 60 : 120,bodyName,mobile ? 22 : tablet ? 26 : 28,muted)
  let sourceFormat=mobile ? "mobile":"pc"
  let source=repo.appendingPathComponent("snapshot/\(sourceFormat)/\(page.id)-\(page.slug).jpg")
  let image=NSImage(contentsOf:source)!
  let sourceRep=image.representations[0]
  let iw=CGFloat(sourceRep.pixelsWide),ih=CGFloat(sourceRep.pixelsHigh)
  let box=mobile ? NSRect(x:68,y:410,width:614,height:1120) : tablet ? NSRect(x:446,y:186,width:1094,height:830) : NSRect(x:544,y:116,width:1312,height:848)
  let scale=min(box.width/iw,box.height/ih),dw=iw*scale,dh=ih*scale
  let frame=rect(box.minX+(box.width-dw)/2,box.minY+(box.height-dh)/2,dw,dh)
  let border=NSBezierPath(roundedRect:frame.insetBy(dx:-9,dy:-9),xRadius:mobile ? 30:22,yRadius:mobile ? 30:22)
  NSGraphicsContext.saveGraphicsState();let shadow=NSShadow();shadow.shadowColor=color(0.17,0.19,0.40,0.13);shadow.shadowBlurRadius=22;shadow.shadowOffset=NSSize(width:0,height:-8);shadow.set();color(1,1,1).setFill();border.fill();NSGraphicsContext.restoreGraphicsState()
  color(0.75,0.77,0.91,0.7).setStroke();border.lineWidth=1;border.stroke()
  NSGraphicsContext.saveGraphicsState();NSBezierPath(roundedRect:frame,xRadius:mobile ? 23:15,yRadius:mobile ? 23:15).addClip();image.draw(in:frame,from:.zero,operation:.sourceOver,fraction:1);NSGraphicsContext.restoreGraphicsState()
  let footerY=h-(mobile ? 56 : 74)
  text(page.id+" / "+page.label,pad,footerY,mobile ? 270:380,44,bodyName,mobile ? 18:24,muted)
  text("演示数据 · 仅作功能展示",mobile ? 318:w-570,footerY,mobile ? 388:506,44,bodyName,mobile ? 17:22,muted,.right)
  NSGraphicsContext.restoreGraphicsState()
  let file=output.appendingPathComponent("\(format)/\(page.id)-\(page.slug).png")
  try rep.representation(using:.png,properties:[:])!.write(to:file)
  print(file.lastPathComponent,Int(w),Int(h))
 }
}
