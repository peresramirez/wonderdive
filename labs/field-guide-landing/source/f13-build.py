"""Bundle approved editorial art and allowlisted F13 geometry, without remote dependencies."""
import base64
import json
import subprocess
from array import array
from pathlib import Path
import re
from xml.etree.ElementTree import Element, SubElement, tostring
from defusedxml.ElementTree import parse

root = Path(__file__).resolve().parents[1]
brand = root.parents[1] / "docs/branding"
font = root / "media/fonts/plus-jakarta-sans-latin-wght-normal.woff2"
number = r"[0-9eE+.,\s-]+"
colors = r"(?:#[a-f0-9]{3,8}|none|black|white|transparent)"
allowed = {"d":r"[a-zA-Z0-9+.,\s-]+", "fill":colors,"stroke":colors,"fill-rule":"nonzero|evenodd",
           "x":number,"y":number,"width":number,"height":number,"transform":r"(?:matrix|translate|scale|rotate)\([0-9eE+.,\s-]+\)",
           "stroke-width":number,"opacity":number}

def artwork(name):
    src=root/"f13"/f"{'disc' if name=='disctop' else name}.svg"
    svg=parse(src).getroot()
    view=svg.attrib["viewBox"]
    assert re.fullmatch(number,view)
    out=Element("svg",{"xmlns":"http://www.w3.org/2000/svg","viewBox":view,"aria-hidden":"true","focusable":"false","data-origin":"F13 Espresso","data-asset":name})
    comments=dict(re.findall(r'id="component-(\d+)"[^>]*>\s*<g\b[^>]*>\s*<!--([A-Za-z -]{1,45})-->',src.read_text()))
    def preserve(s,parent):
        tag=s.tag.rsplit("}",1)[-1]
        if tag not in {"g","path","rect"} or s.get("data-role")=="background":return
        attrs={k:v for k,v in s.attrib.items() if k in allowed and re.fullmatch(allowed[k],v,re.I)}
        part=comments.get(s.get("data-component-id","")) or s.get("data-part")
        if part and not re.fullmatch(r"[A-Za-z0-9 -]{1,45}",part):part=None
        if part:attrs["data-part"]=part
        d=SubElement(parent,tag,attrs)
        for child in s: preserve(child,d)
    for child in svg: preserve(child,out)
    if name=="lumbar":
        out.set("viewBox","-61 -60 233 315")
        for group in out.findall("g"):
            k=group.get("data-part")
            if not k:continue
            color={"annulus-fibrosus":"#589784","nucleus-pulposus":"#e9b54f","nerve-root":"#c67865"}.get(k,"#eadcc2")
            for p in group.iter("path"):p.set("fill",color);p.set("stroke","#314a3c")
    if name=="disctop":
        out.set("viewBox","145 530 725 510")
        for group in list(out):
            k=group.get("data-part")
            if k not in ("annulus fibrosus","nucleus pulposus"):out.remove(group);continue
            for p in group.iter("path"):p.set("fill","#589784" if k=="annulus fibrosus" else "#e9b54f")
    paths=list(out.iter("path"))
    assert paths
    for i,shape in enumerate(paths):
        shape.set("style",f"--delay:{round(1100*i/len(paths))}ms")
    return tostring(out,encoding="unicode")

def data(mime,p): return f"data:{mime};base64,"+base64.b64encode(p.read_bytes()).decode()
def bundle():
    page=(root/"source/f13-landing.html").read_text()
    page=page.replace("__TRACE_CODE__",(root/"source/hero-trace.js").read_text()).replace("__TRACE_DATA__",(root/"media/explorer-paths.json").read_text())
    for ext in ("css","js","html"):
        page=page.replace("__JOURNEY"+ext.upper()+"__",(root/"source"/f"journey.{ext}").read_text())
    page=page.replace("__RANKS__",(root/"source/ranks.html").read_text())
    page=page.replace("</style>",(root/"source/surface.css").read_text()+"\n</style>",1)
    extras="\n".join((root/"source"/f"{part}.js").read_text() for part in ("surface","explore","shared","quiz","wordmark"))
    page=page.replace("function mountJourney(guide){",extras+"\nsetupPublicRanks();paperRubbing();writeWordmark(document.getElementById('home-mark'));\nfunction mountJourney(guide){")
    guide=json.loads((root/"media/voice/guide.json").read_text())
    for clip in guide["clips"].values():
        path=root/"media/voice"/clip.pop("file")
        clip["src"]=data("audio/mpeg",path)
        samples=array("h",subprocess.check_output(["ffmpeg","-v","error","-i",str(path),"-f","s16le","-ar","4000","-ac","1","-"]))
        size=len(samples)//32
        energy=[sum(abs(n) for n in samples[i*size:(i+1)*size])/size for i in range(32)]
        clip["wave"]=[max(8,round(100*(n/max(energy))**.7)) for n in energy]
    page=page.replace("__GUIDE__",json.dumps(guide).replace("<",r"\u003c"))
    page=page.replace("__TOKENS__",(brand/"tokens.css").read_text()).replace("__FONT__",data("font/woff2",font)).replace("__MOTION__",(root/"source/motion.js").read_text())
    pencil=artwork("pencil").replace("<svg ",'<svg width="1024" height="1024" ',1)
    page=page.replace("__WORDMARK__",(root/"media/wordmark.svg").read_text().replace("__STYLUS__",pencil))
    for key,mime,filename in [("PAPER","image/webp","paper-grain.webp"),("CHARCOAL","image/webp","charcoal-grain.webp"),("FIBRE","image/webp","fibres.webp")]:
        if "__"+key+"__" in page:page=page.replace("__"+key+"__",data(mime,root/"media"/filename))
    for name in ("journal","pencil","lumbar","disctop","trophy","medal"):
        safe=artwork(name)
        page=page.replace(f"__{name.upper()}__",safe)
        if name=="pencil":
            icon=base64.b64encode(safe.encode()).decode()
            page=page.replace("__ICON__","data:image/svg+xml;base64,"+icon)
    base=page
    page=base.replace("__COVER_KIND__","paper").replace("__COVER__",data("image/webp",brand/"assets/field-guide.webp")).replace("__TRACE_CLIP__","null")
    assert not re.search(r"__[A-Z_]+__",page)
    ids=re.findall(r' id="([^"]+)"',page);assert len(ids)==len(set(ids))
    assert set(re.findall(r'href="#([^"]+)"',page)).issubset(ids)
    output = root / "dist"
    output.mkdir(exist_ok=True)
    (output/"paper.html").write_text(page)
    cutout=base.replace("__COVER_KIND__","cutout").replace("__COVER__",data("image/webp",root/"media/explorer-cutout.webp")).replace("__TRACE_CLIP__",(root/"media/explorer-cutout-clip.json").read_text())
    assert not re.search(r"__[A-Z_]+__",cutout)
    (output/"index.html").write_text(cutout)
if __name__=="__main__":bundle()
