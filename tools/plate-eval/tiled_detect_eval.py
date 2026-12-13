"""比較「只偵測整張畫面」與「整張＋切 2×2 重疊區塊」的車牌偵測（Python 對照，結果與瀏覽器版一致）。

切塊：每塊約畫面寬 55%、高 56%，貼著區塊內側邊緣的框（被切到的半框）丟掉；
合併：依分數排序，與已保留框 IoU > 0.3 或被包含 70% 以上者丟掉。只印統計與檔名序號，不印車牌。

用法：.venv/Scripts/python tools/plate-eval/tiled_detect_eval.py <整張畫面資料夾> [輸出框.json]
"""
import json, sys, time, cv2, numpy as np, onnxruntime as ort
from open_image_models.detection.core.yolo_v9.preprocess import preprocess
FOLDER=sys.argv[1].rstrip('/\\')+'/'
s=ort.InferenceSession('plate-ocr/models/yolo-v9-t-640-license-plates-end2end.onnx',providers=['CPUExecutionProvider'])
def det(img, ox=0, oy=0, inner=None):
    x,(r,_),(dw,dh)=preprocess(img,640); p=s.run(None,{'images':x})[0]; out=[]
    h,w=img.shape[:2]
    for row in p:
        x1,y1,x2,y2=(row[1]-dw)/r,(row[2]-dh)/r,(row[3]-dw)/r,(row[4]-dh)/r
        x1,y1,x2,y2=max(0,x1),max(0,y1),min(w,x2),min(h,y2)
        if x2<=x1 or y2<=y1: continue
        if inner:  # drop boxes touching a tile edge that is inside the frame
            L,T,R,B=inner; e=4
            if (L and x1<e) or (T and y1<e) or (R and x2>w-e) or (B and y2>h-e): continue
        out.append([float(x1+ox),float(y1+oy),float(x2+ox),float(y2+oy),float(row[6])])
    return out
def iou(a,b):
    iw=max(0,min(a[2],b[2])-max(a[0],b[0])); ih=max(0,min(a[3],b[3])-max(a[1],b[1])); i=iw*ih
    sa=(a[2]-a[0])*(a[3]-a[1]); sb=(b[2]-b[0])*(b[3]-b[1]); return i/(sa+sb-i), i/min(sa,sb)
def merge(boxes):
    keep=[]
    for b in sorted(boxes,key=lambda b:-b[4]):
        if all(not (iou(b,k)[0]>0.3 or iou(b,k)[1]>0.7) for k in keep): keep.append(b)
    return keep
def target(boxes,crop,t):
    x,y,w,h=crop['x'],crop['y'],crop['w'],crop['h']; best=None; bi=0
    for b in boxes:
        if b[4]<t: continue
        iw=max(0,min(b[2],x+w)-max(b[0],x)); ih=max(0,min(b[3],y+h)-max(b[1],y)); it=iw*ih
        if it/((b[2]-b[0])*(b[3]-b[1]))>=0.5 and it>bi: best=b; bi=it
    return best
rows=[json.loads(l) for l in open(FOLDER+'manifest.jsonl',encoding='utf-8')]
res={'full':[], 'tiled':[]}; tf=tt=0
for r in rows:
    img=cv2.imread(FOLDER+r['file']); H,W=img.shape[:2]
    t0=time.time(); full=det(img); tf+=time.time()-t0
    tw,th=round(W*0.55),round(H*0.56); tiles=[]
    t0=time.time()
    for ty in (0,H-th):
        for tx in (0,W-tw):
            inner=(tx>0, ty>0, tx+tw<W, ty+th<H)
            tiles+=det(img[ty:ty+th,tx:tx+tw],tx,ty,inner)
    tt+=time.time()-t0
    res['full'].append((r,full)); res['tiled'].append((r,merge(full+tiles)))
n=len(rows)
for t in (0.1,0.25):
    for k in ('full','tiled'):
        hit=sum(1 for r,b in res[k] if target(b,r['crop'],t)); c=sum(sum(1 for x in b if x[4]>=t) for r,b in res[k])
        print(f'thr {t} {k:5s}: target {hit}/{n}  cand/frame {c/n:.2f}  non-target {c-hit}')
print(f'time per frame (python CPU): full {tf/n*1000:.0f} ms, tiles extra {tt/n*1000:.0f} ms')
# new targets found by tiles, and new non-target boxes for review
newT=[r['file'] for (r,f),(_,tb) in zip(res['full'],res['tiled']) if not target(f,r['crop'],0.1) and target(tb,r['crop'],0.1)]
print('targets newly found by tiles:', newT)
if len(sys.argv)>2: json.dump({k:[(r['file'],b) for r,b in v] for k,v in res.items()}, open(sys.argv[2],'w'))
