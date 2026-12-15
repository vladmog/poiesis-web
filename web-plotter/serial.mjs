// One request at a time. Keep partial lines between USB packets.
export class EbbPort {
  static async connect(serial) {
    const port=await serial.requestPort({filters:[{usbVendorId:0x04d8,usbProductId:0xfd92}]});
    await port.open({baudRate:9600});
    const device=new EbbPort(port);
    try {
      const version=await device.command('V', /^EBB.*(?:Firmware|Version)/i);
      device.version=version;
      await device.releaseMotors();
      return device;
    } catch(error) {
      await device.close();
      throw error;
    }
  }
  constructor(port) {
    this.port=port;
    this.reader=port.readable.getReader();
    this.writer=port.writable.getWriter();
    this.reading=this.read();
  }
  async read() {
    let tail='';
    const decoder=new TextDecoder();
    try {
      while(true) {
        const {done,value}=await this.reader.read();
        if(done) break;
        const lines=(tail+decoder.decode(value,{stream:true})).split(/[\r\n]+/);
        tail=lines.pop();
        for(const line of lines) {
          if(line.startsWith('!')) this.pending?.reject(Error(line));
          else if(this.pending?.match.test(line)) {
            if(this.pending.trailingAck) {
              this.pending.data=line;
              this.pending.match=/^OK$/i;
              this.pending.trailingAck=false;
            } else this.pending.resolve(this.pending.data ?? line);
          }
        }
      }
    } catch(error) { this.failure=error; }
    this.failure ||= Error('USB connection closed.');
    this.pending?.reject(this.failure);
    this.reader.releaseLock();
    this.onclose?.();
  }
  async releaseMotors() {
    await this.command('EM,0,0');
    const version = /(?:firmware|version)[^0-9]*(\d+)\.(\d+)/i.exec(this.version);
    const hasQE = version && (+version[1] > 2 || (+version[1] === 2 && +version[2] >= 8));
    // EM can be acknowledged while still in the FIFO. Read both drivers.
    for (let attempt = 0; attempt < 8; attempt++) {
      let released;
      if (hasQE) {
        const state = await this.command('QE', /^\d+,\d+$/, true);
        released = state.split(',').every(axis => Number(axis) === 0);
      } else {
        // Older EBBs have active-low motor enable pins (as used by Plotink).
        const first = await this.command('PI,E,0', /^PI,[01]$/);
        const second = await this.command('PI,C,1', /^PI,[01]$/);
        released = first === 'PI,1' && second === 'PI,1';
      }
      if (released) return;
      if (attempt === 3) await this.command('EM,0,0');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw Error('The AxiDraw still reports a powered X/Y motor after release (' + this.version + ').');
  }
  // EBB 2.x has one waiting motion slot. EBB 3.x can be configured with
  // a deeper FIFO; keep host pacing when that would queue a long run ahead.
  async hasSingleMotionSlot() {
    const version = /(?:firmware|version)[^0-9]*(\d+)\.(\d+)\.(\d+)/i.exec(this.version);
    if (!version) return false;
    const [major, minor, patch] = version.slice(1).map(Number);
    if (major >= 3) {
      const depth = await this.command('QU,3', /^(?:QU,)?\d+$/, true);
      this.useGeneralStatus = true;
      return Number(depth.replace(/^QU,/, '')) === 1;
    }
    return major === 2 && (minor > 4 || (minor === 4 && patch >= 4));
  }
  async motionBusy() {
    if (this.useGeneralStatus) {
      const status = await this.command('QG', /^[0-9a-f]{2}$/i);
      return (parseInt(status, 16) & 0x09) !== 0; // executing or queued
    }
    const state = await this.command('QM', /^QM,[01],[01],[01],[01]$/);
    const [, executing, , , queued] = state.split(',');
    return executing === '1' || queued === '1';
  }
  async buttonPressed() {
    return (await this.command('QB', /^[01]$/, true))==='1';
  }
  async command(command,match=/^OK$/i,trailingAck=false) {
    if(this.failure) throw this.failure;
    if(this.pending) throw Error('Another serial command is pending.');
    let timer;
    try {
      return await new Promise((resolve,reject)=>{
        this.pending={match,resolve,reject,trailingAck};
        timer=setTimeout(()=>reject(Error('Plotter did not acknowledge '+command.split(',')[0]+'.')),2200);
        this.writer.write(new TextEncoder().encode(command+'\r')).catch(reject);
      });
    } finally { clearTimeout(timer); this.pending=null; }
  }
  async close() {
    if(this.closing) return this.closing;
    this.closing=(async()=>{
      await this.reader.cancel().catch(()=>{});
      await this.reading;
      this.writer.releaseLock();
      await this.port.close();
    })();
    return this.closing;
  }
}
