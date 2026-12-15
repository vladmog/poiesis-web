"""Immutable, display-only paper reference images."""
from __future__ import annotations
from hashlib import sha256
from io import BytesIO
import math
from pathlib import Path
from typing import Annotated, Literal

from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, model_validator
from . import photo_source

Unit = Annotated[float, Field(ge=0, le=1, allow_inf_nan=False)]
Point = tuple[Unit, Unit]
ASSET = r"^paper-[a-f0-9]{64}\.jpg$"
FULL = ((0.,0.),(1.,0.),(1.,1.),(0.,1.))

class SolidBackground(BaseModel):
    model_config = ConfigDict(extra="forbid")
    color: str = Field(pattern=r"^#[0-9a-fA-F]{6}$", description="Display-only paper color in six-digit hexadecimal RGB.")


class Background(BaseModel):
    model_config = ConfigDict(extra="forbid")
    asset: str = Field(pattern=ASSET)
    corners: tuple[Point,Point,Point,Point] = FULL
    rotation: Literal[0,90,180,270] = 0
    dim: Unit = 0

    @model_validator(mode="after")
    def convex(self):
        for i,p in enumerate(self.corners):
            q,r=self.corners[(i+1)%4],self.corners[(i+2)%4]
            if (q[0]-p[0])*(r[1]-q[1])-(q[1]-p[1])*(r[0]-q[0]) <= 1e-7:
                raise ValueError("Choose four clockwise corners starting at the top left.")
        return self

def store_image(project: Path, raw: bytes):
    image,_,_=photo_source.decode(BytesIO(raw))
    buf=BytesIO()
    image.save(buf,format="JPEG",quality=94)
    data=buf.getvalue()
    asset="paper-"+sha256(data).hexdigest()+".jpg"
    dest=photo_source.asset_path(project,asset)
    dest.parent.mkdir(exist_ok=True)
    if not dest.exists():
        from tempfile import NamedTemporaryFile
        with NamedTemporaryFile(dir=dest.parent,delete=False) as tmp:
            tmp.write(data)
        Path(tmp.name).replace(dest)
    return {"asset":asset, "width":image.width, "height":image.height}

def sample_brightness(path, bg, x, y):
    if not (0 <= x <= 1 and 0 <= y <= 1):
        raise ValueError("Photo X and Y must be between 0 and 1")
    source = path if bg.corners == FULL and bg.rotation == 0 else BytesIO(rectify(path, bg))
    with Image.open(source) as image:
        point = (round(x * (image.width - 1)), round(y * (image.height - 1)))
        r, g, b = image.getpixel(point)
        return (0.299*r + 0.587*g + 0.114*b) / 255


def rectify(path, bg):
    with Image.open(path) as src:
        q=[(x*src.width,y*src.height) for x,y in bg.corners]
        (x,y),(a,b),(c,d),(e,f)=q
        ax,bx=a-c,e-c
        ay,by=b-d,f-d
        rx,ry=x-a+c-e,y-b+d-f
        det=ax*by-bx*ay
        g,h=(rx*by-bx*ry)/det,(ax*ry-rx*ay)/det
        w=max(1,round(max(math.dist(q[0],q[1]),math.dist(q[3],q[2]))))
        height=max(1,round(max(math.dist(q[0],q[3]),math.dist(q[1],q[2]))))
        matrix=((a-x+g*a)/w,(e-x+h*e)/height,x,(b-y+g*b)/w,(f-y+h*f)/height,y,g/w,h/height)
        image=src.transform((w,height),Image.Transform.PERSPECTIVE,matrix,Image.Resampling.BICUBIC)
        if bg.rotation:
            image=image.transpose({90:Image.Transpose.ROTATE_270,180:Image.Transpose.ROTATE_180,270:Image.Transpose.ROTATE_90}[bg.rotation])
        buf=BytesIO()
        image.save(buf,format="JPEG",quality=93)
        return buf.getvalue()
